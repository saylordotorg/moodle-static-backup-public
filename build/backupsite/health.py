def origin_healthy(status: int | None, body: str, elapsed: float) -> tuple[bool, str]:
    """Same rules as worker/src/health.ts probeHealthy. A 200 with the login form is healthy even if the page also
    says "maintenance mode" (an admin notice can); the maintenance text counts only without the form, or on a 503."""
    if status is None:
        return False, "network"
    body = body or ""
    has_form = 'name="logintoken"' in body
    if (not has_form or status == 503) and "maintenance mode" in body.lower():
        return False, "maintenance"
    if status >= 500:
        return False, f"http {status}"
    if elapsed > 10:
        return False, "slow"
    if status != 200 or not has_form:
        return False, "no login form" if status == 200 else f"http {status}"
    return True, "ok"
