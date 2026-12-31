
export async function onRequestPost({ request, env }) {
  const json = (data, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store"
      }
    });

  // Check required environment variables.
  if (
    !env.SUPABASE_URL ||
    !env.SUPABASE_ANON_KEY ||
    !env.CAMPAY_APP_USERNAME ||
    !env.CAMPAY_APP_PASSWORD
  ) {
    return json({
      success: false,
      error: "Required environment variable is missing."
    }, 500);
  }

  // Require an authenticated user.
  const authorization = request.headers.get("Authorization") || "";

  if (!authorization.startsWith("Bearer ")) {
    return json({
      success: false,
      error: "Owner login required."
    }, 401);
  }

  const token = authorization.slice(7);

  try {
    // STEP 1: Verify the Supabase login.
    const userResponse = await fetch(
      `${env.SUPABASE_URL}/auth/v1/user`,
      {
        method: "GET",
        headers: {
          apikey: env.SUPABASE_ANON_KEY,
          Authorization: `Bearer ${token}`
        }
      }
    );

    if (!userResponse.ok) {
      return json({
        success: false,
        error: "Your login session is invalid or expired."
      }, 401);
    }

    // STEP 2: Verify active ASIF owner access.
    const ownerResponse = await fetch(
      `${env.SUPABASE_URL}/rest/v1/rpc/is_asif_owner`,
      {
        method: "POST",
        headers: {
          apikey: env.SUPABASE_ANON_KEY,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: "{}"
      }
    );

    if (!ownerResponse.ok) {
      return json({
        success: false,
        error: "Could not verify ASIF owner permissions."
      }, 403);
    }

    const isOwner = await ownerResponse.json();

    if (isOwner !== true) {
      return json({
        success: false,
        error: "Active ASIF owner access required."
      }, 403);
    }

    // STEP 3: Select CamPay environment.
    const environment =
      String(env.CAMPAY_ENVIRONMENT || "DEV").toUpperCase();

    if (environment !== "DEV" && environment !== "PROD") {
      return json({
        success: false,
        error: "Invalid CamPay environment configuration."
      }, 500);
    }

    const baseUrl = environment === "PROD"
      ? "https://www.campay.co"
      : "https://demo.campay.net";

    // STEP 4: Request a CamPay token using JSON credentials.
    // This is authentication only. No payment is created.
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

    // Read provider response without exposing credentials or token.
    const raw = await response.text();

    let data = null;

    try {
      data = JSON.parse(raw);
    } catch {
      data = null;
    }

    // STEP 5: Handle authentication failure.
    if (
      !response.ok ||
      typeof data?.token !== "string" ||
      !data.token
    ) {
      return json({
        success: false,
        stage: "campay_authentication",
        environment,
        http_status: response.status,
        provider_error_code:
          typeof data?.code === "string"
            ? data.code
            : typeof data?.error === "string"
              ? data.error
              : null,
        message:
          "CamPay did not issue an access token. No payment was submitted."
      }, 502);
    }

    // STEP 6: Authentication succeeded.
    // Never return the access token to the browser.
    return json({
      success: true,
      stage: "campay_authentication",
      environment,
      http_status: response.status,
      message:
        "CamPay authentication succeeded. No payment was submitted."
    });

  } catch (error) {
    return json({
      success: false,
      stage: "campay_authentication",
      error:
        "The authentication test could not complete. Check network connectivity and try again."
    }, 502);
  }
}
