
export async function onRequestPost({ request, env }) {
  const json = (data, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store"
      }
    });

  if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY ||
      !env.SUPABASE_SERVICE_ROLE_KEY ||
      !env.CAMPAY_APP_USERNAME || !env.CAMPAY_APP_PASSWORD) {
    return json({ success: false, error: "Required environment variable is missing." }, 500);
  }

  const authorization = request.headers.get("Authorization") || "";
  if (!authorization.startsWith("Bearer ")) {
    return json({ success: false, error: "Owner login required." }, 401);
  }

  const token = authorization.slice(7);

  try {
    // Confirm the caller has a valid Supabase login.
    const userResponse = await fetch(
      `${env.SUPABASE_URL}/auth/v1/user`,
      {
        headers: {
          apikey: env.SUPABASE_ANON_KEY,
          Authorization: `Bearer ${token}`
        }
      }
    );

    if (!userResponse.ok) {
      return json({ success: false, error: "Your login session is invalid or expired." }, 401);
    }

    // Confirm this logged-in user is an active ASIF owner.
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

    if (!ownerResponse.ok || await ownerResponse.json() !== true) {
      return json({ success: false, error: "Active ASIF owner access required." }, 403);
    }

    // Authentication test only. No collection request is made.
    const baseUrl = env.CAMPAY_ENVIRONMENT === "PROD"
      ? "https://www.campay.co"
      : "https://demo.campay.net";

    const credentials = btoa(
      `${env.CAMPAY_APP_USERNAME}:${env.CAMPAY_APP_PASSWORD}`
    );

    const response = await fetch(`${baseUrl}/api/token/`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${credentials}`,
        "Content-Type": "application/json"
      }
    });

    const raw = await response.text();
    let data = null;

    try {
      data = JSON.parse(raw);
    } catch {
      data = null;
    }

    if (!response.ok || typeof data?.token !== "string" || !data.token) {
      return json({
        success: false,
        stage: "campay_authentication",
        http_status: response.status,
        provider_error_code:
          typeof data?.code === "string" ? data.code :
          typeof data?.error === "string" ? data.error : null,
        message: "CamPay did not issue an access token. No payment was submitted."
      }, 502);
    }

    return json({
      success: true,
      stage: "campay_authentication",
      http_status: response.status,
      message: "CamPay authentication succeeded. No payment was submitted."
    });
  } catch {
    return json({
      success: false,
      error: "The authentication test could not reach the provider."
    }, 502);
  }
}
