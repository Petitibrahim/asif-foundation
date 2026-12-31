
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

async function getRows(env, path) {
  const response = await supabaseRequest(env, path);

  if (!response.ok) {
    throw new Error("DATABASE_READ_FAILED");
  }

  const rows = await response.json();

  return Array.isArray(rows) ? rows : [];
}

async function recordEventIfMissing(env, paymentId, eventType, details = {}) {
  try {
    const existing = await getRows(
      env,
      `asif_payment_events?payment_id=eq.${encodeURIComponent(paymentId)}&event_type=eq.${encodeURIComponent(eventType)}&select=id&limit=1`
    );

    if (existing.length > 0) {
      return true;
    }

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
  } catch {
    return false;
  }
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
    throw new Error("CAMPAY_AUTH_FAILED");
  }

  return data.token.trim();
}

async function loadPayment(env, paymentId) {
  const rows = await getRows(
    env,
    `asif_fee_payments?id=eq.${encodeURIComponent(paymentId)}&select=id,invoice_id,amount,currency,payment_method,payment_status,transaction_reference,provider_transaction_id,receipt_number&limit=1`
  );

  return rows[0] || null;
}

async function updatePayment(env, paymentId, values) {
  const response = await supabaseRequest(
    env,
    `asif_fee_payments?id=eq.${encodeURIComponent(paymentId)}&payment_status=eq.pending`,
    {
      method: "PATCH",
      headers: {
        Prefer: "return=representation"
      },
      body: JSON.stringify(values)
    }
  );

  if (!response.ok) {
    throw new Error("PAYMENT_UPDATE_FAILED");
  }

  const rows = await response.json();

  return Array.isArray(rows) ? rows : [];
}

export async function onRequestPost({ request, env }) {
  try {
    // 1. Check server configuration.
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

    // 2. Validate CamPay environment.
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

    // 3. Require a same-origin request.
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

    // 4. Authenticate the parent.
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
          message: "A verified parent account is required."
        },
        403
      );
    }

    // 5. Validate payment ID.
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

    const paymentId = String(body.payment_id || "").trim();

    const uuidPattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    if (!uuidPattern.test(paymentId)) {
      return json(
        {
          success: false,
          message: "Invalid payment reference."
        },
        400
      );
    }

    // 6. Load the payment.
    const payment = await loadPayment(env, paymentId);

    if (!payment) {
      return json(
        {
          success: false,
          message: "Payment record not found."
        },
        404
      );
    }

    // 7. Verify invoice and student ownership.
    const invoices = await getRows(
      env,
      `asif_fee_invoices?id=eq.${encodeURIComponent(payment.invoice_id)}&select=id,student_id&limit=1`
    );

    const invoice = invoices[0];

    if (!invoice) {
      return json(
        {
          success: false,
          message: "Invoice record not found."
        },
        404
      );
    }

    const students = await getRows(
      env,
      `asif_students?id=eq.${encodeURIComponent(invoice.student_id)}&select=id,parent_email&limit=1`
    );

    const student = students[0];

    if (
      !student ||
      !student.parent_email ||
      student.parent_email.trim().toLowerCase() !==
        parent.email.trim().toLowerCase()
    ) {
      return json(
        {
          success: false,
          message: "You are not authorized to view this payment."
        },
        403
      );
    }

    // 8. Return already confirmed payments.
    if (payment.payment_status === "confirmed") {
      const auditSaved = await recordEventIfMissing(
        env,
        paymentId,
        "campay_payment_confirmed",
        {
          recovered: true,
          receipt_number: payment.receipt_number || null
        }
      );

      return json({
        success: true,
        confirmed: true,
        status: "confirmed",
        payment_id: paymentId,
        receipt_number: payment.receipt_number || null,
        audit_warning: !auditSaved,
        message: "Payment has already been confirmed."
      });
    }

    // 9. Return already failed or cancelled payments.
    if (["failed", "cancelled"].includes(payment.payment_status)) {
      const auditType =
        payment.payment_status === "failed"
          ? "campay_payment_status_recovered"
          : "campay_payment_cancelled";

      const auditSaved = await recordEventIfMissing(
        env,
        paymentId,
        auditType,
        { recovered: true }
      );

      return json({
        success: true,
        confirmed: false,
        status: payment.payment_status,
        payment_id: paymentId,
        audit_warning: !auditSaved,
        message:
          payment.payment_status === "failed"
            ? "The provider reported that this payment failed."
            : "This payment has been cancelled."
      });
    }

    // 10. Only online pending payments can be checked.
    if (
      !["mtn_momo", "orange_money"].includes(payment.payment_method) ||
      payment.payment_status !== "pending"
    ) {
      return json(
        {
          success: false,
          message: "This payment cannot be checked through CamPay."
        },
        400
      );
    }

    if (
      !payment.provider_transaction_id ||
      !payment.transaction_reference
    ) {
      return json(
        {
          success: false,
          pending: true,
          manual_reconciliation_required: true,
          payment_id: paymentId,
          status: "pending",
          message:
            "The provider reference is not available yet. Do not create another payment. Please contact ASIF for verification."
        },
        202
      );
    }

    // 11. Obtain CamPay access token.
    const campayToken = await getCampayToken(env, baseUrl);

    // 12. Ask CamPay for the actual transaction status.
    const providerReference = String(
      payment.provider_transaction_id
    ).trim();

    const statusResponse = await fetch(
      `${baseUrl}/api/transaction/${encodeURIComponent(providerReference)}/`,
      {
        method: "GET",
        headers: {
          Authorization: `Token ${campayToken}`,
          "Content-Type": "application/json"
        }
      }
    );

    const providerData = await statusResponse.json().catch(() => null);

    if (!statusResponse.ok || !providerData) {
      return json(
        {
          success: false,
          pending: true,
          payment_id: paymentId,
          status: "pending",
          message:
            "The payment provider could not be checked. Your payment remains pending. Please try checking again later."
        },
        202
      );
    }

    // 13. Require an exact provider transaction reference match.
    if (
      typeof providerData.reference !== "string" ||
      !providerData.reference.trim() ||
      providerData.reference.trim() !== providerReference
    ) {
      await recordEventIfMissing(
        env,
        paymentId,
        "campay_reference_mismatch",
        {
          expected_reference: providerReference,
          provider_reference_received:
            typeof providerData.reference === "string"
              ? providerData.reference.slice(0, 120)
              : null
        }
      );

      return json(
        {
          success: false,
          pending: true,
          payment_id: paymentId,
          message: "Provider reference verification failed."
        },
        202
      );
    }

    // 14. Require a collect transaction.
    if (
      typeof providerData.endpoint !== "string" ||
      providerData.endpoint.trim().toLowerCase() !== "collect"
    ) {
      await recordEventIfMissing(
        env,
        paymentId,
        "campay_endpoint_mismatch",
        {
          expected_endpoint: "collect",
          provider_endpoint:
            typeof providerData.endpoint === "string"
              ? providerData.endpoint.slice(0, 80)
              : null
        }
      );

      return json(
        {
          success: false,
          pending: true,
          payment_id: paymentId,
          message: "Provider transaction type verification failed."
        },
        202
      );
    }

    // 15. Verify external reference.
    if (
      typeof providerData.external_reference !== "string" ||
      providerData.external_reference.trim() !==
        String(payment.transaction_reference).trim()
    ) {
      await recordEventIfMissing(
        env,
        paymentId,
        "campay_external_reference_mismatch",
        {
          expected_reference: payment.transaction_reference,
          provider_external_reference:
            typeof providerData.external_reference === "string"
              ? providerData.external_reference.slice(0, 120)
              : null
        }
      );

      return json(
        {
          success: false,
          pending: true,
          payment_id: paymentId,
          message: "Payment reference verification failed."
        },
        202
      );
    }

    // 16. Verify amount and currency.
    const providerAmount = Number(providerData.amount);
    const databaseAmount = Number(payment.amount);

    if (
      !Number.isFinite(providerAmount) ||
      providerAmount !== databaseAmount ||
      String(providerData.currency || "").toUpperCase() !== "XAF" ||
      String(payment.currency || "").toUpperCase() !== "XAF"
    ) {
      await recordEventIfMissing(
        env,
        paymentId,
        "campay_amount_or_currency_mismatch",
        {
          expected_amount: databaseAmount,
          provider_amount: Number.isFinite(providerAmount)
            ? providerAmount
            : null,
          provider_currency: providerData.currency || null
        }
      );

      return json(
        {
          success: false,
          pending: true,
          payment_id: paymentId,
          message:
            "The provider amount or currency did not match the invoice payment. ASIF must review this transaction."
        },
        202
      );
    }

    // 17. Verify the payment operator.
    const operator = String(
      providerData.operator || ""
    ).toUpperCase();

    const expectedOperator =
      payment.payment_method === "mtn_momo"
        ? "MTN"
        : "ORANGE";

    if (operator !== expectedOperator) {
      await recordEventIfMissing(
        env,
        paymentId,
        "campay_operator_mismatch",
        {
          expected_operator: expectedOperator,
          provider_operator: operator || null
        }
      );

      return json(
        {
          success: false,
          pending: true,
          payment_id: paymentId,
          message: "The payment operator could not be verified."
        },
        202
      );
    }

    // 18. Interpret provider status.
    const providerStatus = String(
      providerData.status || ""
    ).toUpperCase();

    if (providerStatus === "PENDING") {
      return json({
        success: true,
        pending: true,
        confirmed: false,
        payment_id: paymentId,
        status: "pending",
        message:
          "Your payment is still pending. Please approve the request on your phone if prompted."
      });
    }

    // 19. Confirm only after every provider check passes.
    if (providerStatus === "SUCCESSFUL") {
      const receiptNumber =
        `ASIF-RCP-${crypto.randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;

      const updatedRows = await updatePayment(
        env,
        paymentId,
        {
          payment_status: "confirmed",
          payment_date: new Date().toISOString(),
          receipt_number: receiptNumber
        }
      );

      const currentPayment = await loadPayment(env, paymentId);

      if (
        updatedRows.length === 0 &&
        currentPayment?.payment_status !== "confirmed"
      ) {
        return json(
          {
            success: false,
            pending: true,
            payment_id: paymentId,
            message:
              "The payment record changed while being verified. Please check again."
          },
          202
        );
      }

      const finalReceipt =
        currentPayment?.receipt_number || receiptNumber;

      const auditSaved = await recordEventIfMissing(
        env,
        paymentId,
        "campay_payment_confirmed",
        {
          provider_reference: providerReference,
          external_reference: payment.transaction_reference,
          amount: databaseAmount,
          currency: "XAF",
          receipt_number: finalReceipt
        }
      );

      return json({
        success: true,
        confirmed: true,
        pending: false,
        payment_id: paymentId,
        status: "confirmed",
        receipt_number: finalReceipt,
        audit_warning: !auditSaved,
        message: "Payment successfully verified and confirmed."
      });
    }

    // 20. Mark failed only when CamPay explicitly reports FAILED.
    if (providerStatus === "FAILED") {
      const updatedRows = await updatePayment(
        env,
        paymentId,
        {
          payment_status: "failed"
        }
      );

      const currentPayment = await loadPayment(env, paymentId);

      if (
        updatedRows.length === 0 &&
        currentPayment?.payment_status !== "failed"
      ) {
        if (currentPayment?.payment_status === "confirmed") {
          return json({
            success: true,
            confirmed: true,
            status: "confirmed",
            payment_id: paymentId,
            receipt_number: currentPayment.receipt_number || null,
            message: "Payment has already been confirmed."
          });
        }

        return json(
          {
            success: false,
            pending: true,
            payment_id: paymentId,
            message:
              "The payment record changed while being verified. Please check again."
          },
          202
        );
      }

      const auditSaved = await recordEventIfMissing(
        env,
        paymentId,
        "campay_payment_failed",
        {
          provider_reference: providerReference,
          external_reference: payment.transaction_reference,
          provider_reason:
            typeof providerData.reason === "string"
              ? providerData.reason.slice(0, 300)
              : null,
          provider_code:
            typeof providerData.code === "string"
              ? providerData.code.slice(0, 80)
              : null
        }
      );

      return json({
        success: true,
        confirmed: false,
        pending: false,
        payment_id: paymentId,
        status: "failed",
        audit_warning: !auditSaved,
        message:
          "CamPay reported that this payment failed. You may contact ASIF for assistance."
      });
    }

    // 21. Unknown statuses must never confirm or fail.
    await recordEventIfMissing(
      env,
      paymentId,
      "campay_unknown_provider_status",
      {
        provider_status: providerStatus || "UNKNOWN"
      }
    );

    return json(
      {
        success: true,
        pending: true,
        confirmed: false,
        payment_id: paymentId,
        status: "pending",
        message:
          "The provider returned an unrecognized status. Your payment remains pending while ASIF verifies it."
      },
      202
    );
  } catch {
    return json(
      {
        success: false,
        pending: true,
        message:
          "Payment verification is temporarily unavailable. No payment status has been changed by this check."
      },
      500
    );
  }
}
