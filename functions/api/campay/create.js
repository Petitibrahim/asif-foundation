
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store"
    }
  });
}

async function supabaseRequest(env, path, options = {}) {
  const baseUrl = env.SUPABASE_URL.replace(/\/+$/, "");

  return fetch(`${baseUrl}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });
}

async function recordEvent(env, paymentId, eventType, details = {}) {
  const response = await supabaseRequest(
    env,
    "asif_payment_events",
    {
      method: "POST",
      headers: {
        Prefer: "return=minimal"
      },
      body: JSON.stringify({
        payment_id: paymentId,
        event_type: eventType,
        event_details: details
      })
    }
  );

  return response.ok;
}

async function markFailed(env, paymentId, reason) {
  if (!paymentId) return false;

  try {
    const response = await supabaseRequest(
      env,
      `asif_fee_payments?id=eq.${encodeURIComponent(paymentId)}&payment_status=eq.pending`,
      {
        method: "PATCH",
        headers: {
          Prefer: "return=representation"
        },
        body: JSON.stringify({
          payment_status: "failed"
        })
      }
    );

    if (!response.ok) return false;

    const updatedRows = await response.json();

    if (!Array.isArray(updatedRows) || updatedRows.length === 0) {
      return false;
    }

    await recordEvent(
      env,
      paymentId,
      "campay_collection_failed_before_submission",
      { reason }
    );

    return true;
  } catch {
    return false;
  }
}

// Extract only selected, bounded diagnostic fields.
// Never store the complete provider response, credentials or tokens.
function getSafeProviderDiagnostics(data, responseText, contentType) {
  const safeString = (value, maxLength = 300) => {
    if (typeof value !== "string") return null;

    return value
      .replace(/[\r\n\t]/g, " ")
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .trim()
      .slice(0, maxLength) || null;
  };

  const code =
    safeString(data?.code, 80) ||
    safeString(data?.error_code, 80) ||
    null;

  const message =
    safeString(data?.message) ||
    safeString(data?.error_description) ||
    safeString(data?.detail) ||
    safeString(data?.reason) ||
    (typeof data?.error === "string"
      ? safeString(data.error)
      : null);

  return {
    provider_error_code: code,
    provider_error_message: message,
    provider_content_type: safeString(contentType, 120),
    provider_response_is_json: Boolean(data),
    provider_response_length: responseText.length
  };
}

async function getCampayToken(env, baseUrl) {
  const response = await fetch(`${baseUrl}/api/token/`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      username: env.CAMPAY_APP_USERNAME,
      password: env.CAMPAY_APP_PASSWORD
    })
  });

  const responseText = await response.text();
  let data = null;

  try {
    data = JSON.parse(responseText);
  } catch {
    data = null;
  }

  if (
    !response.ok ||
    !data ||
    typeof data.token !== "string" ||
    !data.token.trim()
  ) {
    const error = new Error("CAMPAY_AUTH_FAILED");
    error.providerHttpStatus = response.status;
    error.providerDiagnostics = getSafeProviderDiagnostics(
      data,
      responseText,
      response.headers.get("Content-Type")
    );

    throw error;
  }

  return data.token.trim();
}

export async function onRequestPost({ request, env }) {
  let paymentId = null;
  let collectionAttempted = false;

  try {
    // 1. Check required server-side configuration.
    const required = [
      "SUPABASE_URL",
      "SUPABASE_ANON_KEY",
      "SUPABASE_SERVICE_ROLE_KEY",
      "CAMPAY_APP_USERNAME",
      "CAMPAY_APP_PASSWORD",
      "CAMPAY_ENVIRONMENT"
    ];

    for (const key of required) {
      if (!env[key]) {
        return json(
          {
            success: false,
            message: "Payment service configuration is incomplete."
          },
          503
        );
      }
    }

    // 2. Accept only the configured CamPay environment.
    const environment = env.CAMPAY_ENVIRONMENT.trim().toUpperCase();

    if (!["DEV", "PROD"].includes(environment)) {
      return json(
        {
          success: false,
          message: "Invalid payment environment configuration."
        },
        503
      );
    }

    const baseUrl =
      environment === "DEV"
        ? "https://demo.campay.net"
        : "https://www.campay.co";

    // 3. Require a same-origin browser request.
    const origin = request.headers.get("Origin");
    const requestOrigin = new URL(request.url).origin;

    if (!origin || origin !== requestOrigin) {
      return json(
        {
          success: false,
          message: "Request origin not allowed."
        },
        403
      );
    }

    // 4. Authenticate the signed-in parent.
    const authorization = request.headers.get("Authorization") || "";
    const bearerMatch = authorization.match(/^Bearer\s+(.+)$/i);

    if (!bearerMatch) {
      return json(
        {
          success: false,
          message: "Please sign in again."
        },
        401
      );
    }

    const accessToken = bearerMatch[1];

    const authResponse = await fetch(
      `${env.SUPABASE_URL.replace(/\/+$/, "")}/auth/v1/user`,
      {
        headers: {
          apikey: env.SUPABASE_ANON_KEY,
          Authorization: `Bearer ${accessToken}`
        }
      }
    );

    if (!authResponse.ok) {
      return json(
        {
          success: false,
          message: "Your session is invalid. Please sign in again."
        },
        401
      );
    }

    const parent = await authResponse.json().catch(() => null);

    if (
      !parent ||
      !parent.id ||
      !parent.email ||
      !parent.email_confirmed_at
    ) {
      return json(
        {
          success: false,
          message: "A verified parent email is required for online payments."
        },
        403
      );
    }

    // 5. Read and validate the payment request.
    const body = await request.json().catch(() => null);

    if (!body) {
      return json(
        {
          success: false,
          message: "Invalid request data."
        },
        400
      );
    }

    const invoiceId = String(body.invoice_id || "").trim();
    const paymentMethod = String(body.payment_method || "").trim();
    const rawPhone = String(body.phone || body.payer_phone || "").trim();

    const uuidPattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    if (!uuidPattern.test(invoiceId)) {
      return json(
        {
          success: false,
          message: "Invalid invoice reference."
        },
        400
      );
    }

    if (!["mtn_momo", "orange_money"].includes(paymentMethod)) {
      return json(
        {
          success: false,
          message: "Unsupported payment method."
        },
        400
      );
    }

    // Cameroon mobile number: 6XXXXXXXX or 2376XXXXXXXX.
    const phone = rawPhone.replace(/[\s()+-]/g, "");

    if (!/^(237)?6[0-9]{8}$/.test(phone)) {
      return json(
        {
          success: false,
          message: "Enter a valid Cameroon mobile number."
        },
        400
      );
    }

    const normalizedPhone = phone.startsWith("237")
      ? phone
      : `237${phone}`;

    // 6. Generate a unique UUID4 accepted by CamPay.
    const externalReference = crypto.randomUUID();

    // 7. Verify invoice ownership and create pending payment.
    const rpcResponse = await supabaseRequest(
      env,
      "rpc/asif_create_online_fee_payment",
      {
        method: "POST",
        body: JSON.stringify({
          p_invoice_id: invoiceId,
          p_parent_email: parent.email,
          p_payment_method: paymentMethod,
          p_payer_phone: normalizedPhone,
          p_transaction_reference: externalReference
        })
      }
    );

    const rpcData = await rpcResponse.json().catch(() => null);

    if (!rpcResponse.ok || !rpcData || rpcData.success !== true) {
      return json(
        {
          success: false,
          message:
            rpcData?.message ||
            rpcData?.error ||
            "The invoice could not be prepared for payment."
        },
        400
      );
    }

    paymentId = rpcData.payment_id;

    if (!paymentId || !rpcData.amount || Number(rpcData.amount) <= 0) {
      return json(
        {
          success: false,
          message: "The payment record could not be verified."
        },
        500
      );
    }

    // 8. Obtain CamPay authentication before collection.
    let campayToken;

    try {
      campayToken = await getCampayToken(env, baseUrl);
    } catch (error) {
      const diagnostic = {
        reason: "CamPay authentication failed before collection submission.",
        provider_http_status:
          Number.isInteger(error?.providerHttpStatus)
            ? error.providerHttpStatus
            : null,
        ...(error?.providerDiagnostics || {})
      };

      await markFailed(
        env,
        paymentId,
        JSON.stringify(diagnostic)
      );

      return json(
        {
          success: false,
          payment_id: paymentId,
          message:
            "CamPay authentication failed. Please contact ASIF for verification."
        },
        502
      );
    }

    // 9. Submit collection request.
    // After this point, an uncertain result must remain pending.
    collectionAttempted = true;

    let collectResponse;
    let responseText;
    let campayData = null;

    try {
      collectResponse = await fetch(`${baseUrl}/api/collect/`, {
        method: "POST",
        headers: {
          Authorization: `Token ${campayToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          amount: String(rpcData.amount),
          currency: "XAF",
          from: normalizedPhone,
          description: "ASIF School Fees",
          external_reference: externalReference
        })
      });

      responseText = await collectResponse.text();

      try {
        campayData = JSON.parse(responseText);
      } catch {
        campayData = null;
      }
    } catch {
      await recordEvent(
        env,
        paymentId,
        "campay_collection_result_uncertain",
        {
          reason: "Network error after collection submission.",
          external_reference: externalReference
        }
      ).catch(() => false);

      return json(
        {
          success: false,
          pending: true,
          payment_id: paymentId,
          message:
            "The payment request may have reached the provider, but its response could not be confirmed. Do not submit another payment. Please contact ASIF for verification."
        },
        202
      );
    }

    // 10. Record safe diagnostics for unsuccessful responses.
    if (!collectResponse.ok || !campayData) {
      const diagnostics = getSafeProviderDiagnostics(
        campayData,
        responseText,
        collectResponse.headers.get("Content-Type")
      );

      await recordEvent(
        env,
        paymentId,
        "campay_collection_result_uncertain",
        {
          reason: "Provider returned an unsuccessful or unreadable response.",
          provider_http_status: collectResponse.status,
          external_reference: externalReference,
          ...diagnostics
        }
      ).catch(() => false);

      return json(
        {
          success: false,
          pending: true,
          payment_id: paymentId,
          message:
            "The provider could not confirm the request. Do not retry this payment until ASIF has checked its status."
        },
        202
      );
    }

    // 11. CamPay must return its transaction reference.
    const providerReference =
      typeof campayData.reference === "string"
        ? campayData.reference.trim()
        : "";

    if (!providerReference) {
      await recordEvent(
        env,
        paymentId,
        "campay_collection_reference_missing",
        {
          external_reference: externalReference,
          provider_response_received: true
        }
      ).catch(() => false);

      return json(
        {
          success: false,
          pending: true,
          manual_reconciliation_required: true,
          payment_id: paymentId,
          message:
            "The provider response did not include a transaction reference. Do not retry. ASIF must reconcile this payment before another attempt."
        },
        202
      );
    }

    // 12. Store provider reference for secure status checking.
    const saveReferenceResponse = await supabaseRequest(
      env,
      `asif_fee_payments?id=eq.${encodeURIComponent(paymentId)}&payment_status=eq.pending`,
      {
        method: "PATCH",
        headers: {
          Prefer: "return=representation"
        },
        body: JSON.stringify({
          provider_transaction_id: providerReference
        })
      }
    );

    const savedRows = saveReferenceResponse.ok
      ? await saveReferenceResponse.json().catch(() => [])
      : [];

    if (!Array.isArray(savedRows) || savedRows.length === 0) {
      await recordEvent(
        env,
        paymentId,
        "campay_provider_reference_storage_failed",
        {
          external_reference: externalReference,
          provider_reference_received: true
        }
      ).catch(() => false);

      return json(
        {
          success: false,
          pending: true,
          manual_reconciliation_required: true,
          payment_id: paymentId,
          message:
            "The provider started the payment, but ASIF could not save its reference. Do not retry. Please contact ASIF for reconciliation."
        },
        202
      );
    }

    // 13. Record successful initiation, not confirmed payment.
    const auditSaved = await recordEvent(
      env,
      paymentId,
      "campay_collection_started",
      {
        external_reference: externalReference,
        provider_reference: providerReference,
        payment_method: paymentMethod,
        currency: "XAF"
      }
    ).catch(() => false);

    // 14. Return pending. Status endpoint alone may confirm payment.
    return json(
      {
        success: true,
        pending: true,
        payment_id: paymentId,
        amount: rpcData.amount,
        currency: "XAF",
        status: "pending",
        provider_reference: providerReference,
        ussd_code:
          typeof campayData.ussd_code === "string"
            ? campayData.ussd_code
            : null,
        operator:
          typeof campayData.operator === "string"
            ? campayData.operator
            : null,
        audit_warning: !auditSaved,
        message:
          "Payment request submitted. Check your phone and approve the Mobile Money request. Your payment will be confirmed after provider verification."
      },
      200
    );
  } catch {
    // Never mark failed after collection may have reached CamPay.
    if (paymentId) {
      if (!collectionAttempted) {
        await markFailed(
          env,
          paymentId,
          "Unexpected server error before collection submission."
        );
      } else {
        await recordEvent(
          env,
          paymentId,
          "campay_create_unexpected_error",
          {
            reason: "Unexpected server error after collection submission.",
            manual_reconciliation_required: true
          }
        ).catch(() => false);
      }
    }

    return json(
      {
        success: false,
        pending: Boolean(paymentId && collectionAttempted),
        payment_id: paymentId,
        message: collectionAttempted
          ? "The payment result is uncertain. Do not retry. Please contact ASIF for verification."
          : "The payment request could not be processed. Please try again later."
      },
      500
    );
  }
}
