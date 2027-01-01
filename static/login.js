const $ = (selector) => document.querySelector(selector);
let csrf = null;
const parameters = new URLSearchParams(location.search);
const candidate = parameters.get("next") || "/";
const next = candidate.startsWith("/") && !candidate.startsWith("//") && !candidate.includes("\\") ? candidate : "/";
async function call(path, body) {
  const response = await fetch(path, { method: body ? "POST" : "GET", headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(csrf ? { "X-CSRF-Token": csrf } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Request failed. Please try again.");
  if (data.csrfToken) csrf = data.csrfToken;
  return data;
}
function handleAccount(data, editing = false) {
  if (!data.user) return;
  if (data.user.mustChangePassword || editing) {
    $("#login-view").hidden = true;
    $("#password-view").hidden = false;
    $("#password-title").textContent = data.user.mustChangePassword ? "First Sign-In: Set Your Password" : "Change Password";
    $("#password-description").textContent = `${data.user.displayName}, please set a new password with at least 10 characters.`;
    $("#password-current").focus();
  } else location.replace(next);
}
for (const [form, action] of [["#login-form", async () => handleAccount(await call("/api/auth/login", { username: $("#login-username").value.trim(), password: $("#login-password").value }))],
  ["#password-form", async () => {
    if ($("#password-new").value !== $("#password-confirm").value) throw new Error("The new passwords do not match.");
    await call("/api/auth/password", { currentPassword: $("#password-current").value, newPassword: $("#password-new").value });
    location.replace(next);
  }]]) {
  $(form).addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = event.currentTarget.querySelector('button[type="submit"]');
    button.disabled = true; $("#login-status").textContent = "";
    try { await action(); } catch (error) { $("#login-status").textContent = error.message; }
    finally { button.disabled = false; }
  });
}
$("#password-logout").addEventListener("click", async () => {
  try { await call("/api/auth/logout", {}); location.replace("/login"); }
  catch (error) { $("#login-status").textContent = error.message; }
});
call("/api/auth/me").then((data) => handleAccount(data, parameters.get("password") === "1"))
  .catch((error) => { $("#login-status").textContent = error.message; });
