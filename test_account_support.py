"""Authenticated test clients backed by each test's disposable database."""
PASSWORD = "Test-only-password-2026"


def login_client(meshscope, username="tester", password=PASSWORD):
    client = meshscope.app.test_client()
    response = client.post("/api/auth/login", json={"username": username, "password": password})
    assert response.status_code == 200, response.json
    client.environ_base["HTTP_X_CSRF_TOKEN"] = response.json["csrfToken"]
    return client


def initialize_account(meshscope):
    return meshscope.user_access.create_user("tester", "Test administrator", PASSWORD, role="admin", must_change=False)
