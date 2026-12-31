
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
    const responseText = await response.text();

    let errorData = null;

    try {
      errorData = JSON.parse(responseText);
    } catch {
      errorData = null;
    }

    const errorCode =
      typeof errorData?.code === "string"
        ? errorData.code.slice(0, 80)
        : "UNKNOWN_DATABASE_ERROR";

    const errorMessage =
      typeof errorData?.message === "string"
        ? errorData.message.slice(0, 250)
        : "Database request failed.";

    const error = new Error("DATABASE_READ_FAILED");
    error.databaseHttpStatus = response.status;
    error.databaseErrorCode = errorCode;
    error.databaseErrorMessage = errorMessage;

    throw error;
  }

  const rows = await response.json();
  return Array.isArray(rows) ? rows : [];
}

// Records every individual check. Unlike final-event recovery,
// this function deliberately does not deduplicate repeated checks.
async function recordEvent(env, paymentId, eventType, details = {}) {
  try {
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

// Used for final events that should exist only once.
async function recordEventIfMissing(
  env,
  paymentId,
  eventType,
  details = {}
) {
  try {
    const existing = await getRows(
      env,
      `asif_payment_events?payment_id=eq.${encodeURIComponent(paymentId)}&event_type=eq.${encodeURIComponent(eventType)}&select=id&limit=1`
    );

    if (existing.length > 0) return true;

    return await recordEvent(
      env,
      paymentId,
      eventType,
      details
    );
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
  let auditPaymentId = null;
  let processingStage = "configuration_check";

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
    processingStage = "environment_validation";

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
    processingStage = "origin_validation";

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
    processingStage = "parent_authentication";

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
    processingStage = "payment_id_validation";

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

    auditPaymentId = paymentId;

    // 6. Load the payment.
    processingStage = "payment_database_lookup";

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
    processingStage = "parent_ownership_verification";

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

    // 8. Record that this authenticated parent initiated a status check.
    const checkStartedAt = new Date().toISOString();

    await recordEvent(
      env,
      paymentId,
      "campay_status_check_started",
      {
        check_started_at: checkStartedAt,
        current_payment_status: payment.payment_status,
        payment_method: payment.payment_method
      }
    );

    // 9. Return already confirmed payments.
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

      await recordEvent(
        env,
        paymentId,
        "campay_status_check_already_confirmed",
        {
          checked_at: new Date().toISOString()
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

    // 10. Return already failed or cancelled payments.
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

      await recordEvent(
        env,
        paymentId,
        "campay_status_check_terminal",
        {
          checked_at: new Date().toISOString(),
          payment_status: payment.payment_status
        }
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

    // 11. Only online pending payments can be checked.
    processingStage = "pending_payment_validation";

    if (
      !["mtn_momo", "orange_money"].includes(payment.payment_method) ||
      payment.payment_status !== "pending"
    ) {
      await recordEvent(
        env,
        paymentId,
        "campay_status_check_not_eligible",
        {
          payment_status: payment.payment_status,
          payment_method: payment.payment_method
        }
      );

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
      await recordEvent(
        env,
        paymentId,
        "campay_status_check_missing_reference",
        {
          provider_reference_available:
            Boolean(payment.provider_transaction_id),
          external_reference_available:
            Boolean(payment.transaction_reference)
        }
      );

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

    // 12. Obtain CamPay access token.
    processingStage = "campay_authentication";

    let campayToken;

    try {
      campayToken = await getCampayToken(env, baseUrl);
    } catch {
      await recordEvent(
        env,
        paymentId,
        "campay_status_authentication_failed",
        {
          environment: environment,
          checked_at: new Date().toISOString()
        }
      );

      return json(
        {
          success: false,
          pending: true,
          payment_id: paymentId,
          status: "pending",
          message:
            "Payment provider authentication failed. Your payment remains pending. Please check again later."
        },
        202
      );
    }

    // 13. Ask CamPay for the actual transaction status.
    processingStage = "campay_status_request";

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

    const responseText = await statusResponse.text();

    let providerData = null;

    try {
      providerData = JSON.parse(responseText);
    } catch {
      providerData = null;
    }

    if (!statusResponse.ok || !providerData) {
      await recordEvent(
        env,
        paymentId,
        "campay_status_api_error",
        {
          provider_http_status: statusResponse.status,
          response_content_type:
            statusResponse.headers.get("Content-Type") || null,
          response_length: responseText.length,
          json_parse_success: Boolean(providerData),
          checked_at: new Date().toISOString()
        }
      );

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

    // 14. Require an exact provider transaction reference match.
    processingStage = "provider_reference_verification";

    if (
      typeof providerData.reference !== "string" ||
      !providerData.reference.trim() ||
      providerData.reference.trim() !== providerReference
    ) {
      await recordEvent(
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
          status: "pending",
          message: "Provider reference verification failed."
        },
        202
      );
    }

    // 15. Require a collect transaction.
    processingStage = "provider_endpoint_verification";

    if (
      typeof providerData.endpoint !== "string" ||
      providerData.endpoint.trim().toLowerCase() !== "collect"
    ) {
      await recordEvent(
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
          status: "pending",
          message: "Provider transaction type verification failed."
        },
        202
      );
    }

    // 16. Verify external reference.
    processingStage = "external_reference_verification";

    if (
      typeof providerData.external_reference !== "string" ||
      providerData.external_reference.trim() !==
        String(payment.transaction_reference).trim()
    ) {
      await recordEvent(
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
          status: "pending",
          message: "Payment reference verification failed."
        },
        202
      );
    }

    // 17. Verify amount and currency.
    processingStage = "amount_currency_verification";

    const providerAmount = Number(providerData.amount);
    const databaseAmount = Number(payment.amount);

    if (
      !Number.isFinite(providerAmount) ||
      providerAmount !== databaseAmount ||
      String(providerData.currency || "").toUpperCase() !== "XAF" ||
      String(payment.currency || "").toUpperCase() !== "XAF"
    ) {
      await recordEvent(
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
          status: "pending",
          message:
            "The provider amount or currency did not match the invoice payment. ASIF must review this transaction."
        },
        202
      );
    }

    // 18. Verify the payment operator.
    processingStage = "operator_verification";

    const operator = String(
      providerData.operator || ""
    ).toUpperCase();

    const expectedOperator =
      payment.payment_method === "mtn_momo"
        ? "MTN"
        : "ORANGE";

    if (operator !== expectedOperator) {
      await recordEvent(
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
          status: "pending",
          message: "The payment operator could not be verified."
        },
        202
      );
    }

    // 19. Interpret provider status.
    processingStage = "provider_status_interpretation";

    const providerStatus = String(
      providerData.status || ""
    ).toUpperCase();

    if (providerStatus === "PENDING") {
      await recordEvent(
        env,
        paymentId,
        "campay_status_check_pending",
        {
          provider_status: "PENDING",
          provider_reference: providerReference,
          checked_at: new Date().toISOString()
        }
      );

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

    // 20. Confirm only after every provider check passes.
    if (providerStatus === "SUCCESSFUL") {
      processingStage = "payment_confirmation";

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
        await recordEvent(
          env,
          paymentId,
          "campay_confirmation_update_conflict",
          {
            provider_status: "SUCCESSFUL",
            current_database_status:
              currentPayment?.payment_status || "not_found"
          }
        );

        return json(
          {
            success: false,
            pending: true,
            payment_id: paymentId,
            status: "pending",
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

      await recordEvent(
        env,
        paymentId,
        "campay_status_check_successful",
        {
          provider_status: "SUCCESSFUL",
          provider_reference: providerReference,
          checked_at: new Date().toISOString()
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

    // 21. Mark failed only when CamPay explicitly reports FAILED.
    if (providerStatus === "FAILED") {
      processingStage = "payment_failure_update";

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

        await recordEvent(
          env,
          paymentId,
          "campay_failure_update_conflict",
          {
            provider_status: "FAILED",
            current_database_status:
              currentPayment?.payment_status || "not_found"
          }
        );

        return json(
          {
            success: false,
            pending: true,
            payment_id: paymentId,
            status: "pending",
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

      await recordEvent(
        env,
        paymentId,
        "campay_status_check_failed",
        {
          provider_status: "FAILED",
          provider_reference: providerReference,
          checked_at: new Date().toISOString()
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

      } catch (error) {
    // Record safe database diagnostics without exposing credentials.
    if (auditPaymentId) {
      await recordEvent(
        env,
        auditPaymentId,
        "campay_status_check_error",
        {
          processing_stage: processingStage,
          error_code:
            typeof error?.message === "string"
              ? error.message.slice(0, 100)
              : "UNKNOWN_ERROR",
          database_http_status:
            error?.databaseHttpStatus || null,
          database_error_code:
            error?.databaseErrorCode || null,
          database_error_message:
            error?.databaseErrorMessage || null,
          checked_at: new Date().toISOString()
        }
      );
    }

    return json(
      {
        success: false,
        pending: true,
        payment_id: auditPaymentId,
        status: "pending",
        message:
          "Payment verification is temporarily unavailable. No payment status has been changed by this check."
      },
      500
    );
  }
}