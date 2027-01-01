export class AdminTasks {
  constructor({ api, getIndex, escapeHtml, toast }) {
    Object.assign(this, { api, getIndex, escapeHtml, toast });
    this.users = []; this.items = []; this.page = 0; this.generation = 0;
    this.$ = (selector) => document.querySelector(selector);
    for (const field of ["sourceId", "case", "poseSource", "method", "sourceGroup", "frameCount"]) {
      this.$(`#admin-filter-${field}`).addEventListener("change", () => this.renderCandidates());
    }
    this.$("#admin-refresh").addEventListener("click", () => this.run(() => this.refresh()));
    this.$("#admin-create-user").addEventListener("submit", (event) => {
      event.preventDefault(); this.run(async () => {
        const data = await this.api("/api/admin/users", { method: "POST", body: JSON.stringify({ username: this.$("#admin-new-username").value.trim(), displayName: this.$("#admin-new-name").value.trim() }) });
        event.target.reset(); this.credentials(data.user.username, data.temporaryPassword); await this.loadUsers();
      });
    });
    this.$("#admin-user-rows").addEventListener("click", (event) => {
      const button = event.target.closest("button[data-user-action]"); if (!button) return;
      const user = this.users.find((candidate) => candidate.id === Number(button.dataset.id)); if (!user) return;
      this.run(async () => {
        if (button.dataset.userAction === "view") { this.$("#admin-detail-user").value = String(user.id); await this.loadItems(); }
        else if (button.dataset.userAction === "reset") { const data = await this.api(`/api/admin/users/${user.id}/reset-password`, { method: "POST", body: "{}" }); this.credentials(user.username, data.temporaryPassword); }
        else { await this.api(`/api/admin/users/${user.id}`, { method: "PATCH", body: JSON.stringify({ active: !user.active }) }); await this.loadUsers(); }
      });
    });
    this.$("#admin-assignees").addEventListener("change", () => this.renderCandidates());
    this.$("#admin-assign").addEventListener("click", () => this.assign("POST"));
    this.$("#admin-unassign").addEventListener("click", () => this.assign("DELETE"));
    this.$("#admin-detail-user").addEventListener("change", () => this.run(() => this.loadItems()));
    this.$("#admin-detail-scope").addEventListener("change", () => this.run(() => this.loadItems()));
    this.$("#admin-detail-status").addEventListener("change", () => { this.page = 0; this.renderItems(); });
    this.$("#admin-detail-search").addEventListener("input", () => { this.page = 0; this.renderItems(); });
    this.$("#admin-detail-previous").addEventListener("click", () => { this.page -= 1; this.renderItems(); });
    this.$("#admin-detail-next").addEventListener("click", () => { this.page += 1; this.renderItems(); });
    this.$("#admin-credential-close").addEventListener("click", () => { this.$("#admin-credential-text").textContent = ""; this.$("#admin-credentials").close(); });
  }

  async run(action) {
    try { await action(); } catch (error) { this.toast(error.message, "error", 7000); this.$("#admin-status").textContent = error.message; }
  }

  show() {
    if (this.index !== this.getIndex()) { this.index = this.getIndex(); this.renderFilters(); }
    if (!this.loaded && !this.loading) this.run(() => this.refresh());
  }

  async refresh() {
    this.loading = true; this.$("#admin-refresh").disabled = true;
    try { await this.loadUsers(); await this.loadItems(); this.loaded = true; this.$("#admin-status").textContent = "Loaded latest accounts, tasks, and shared reviews"; }
    finally { this.loading = false; this.$("#admin-refresh").disabled = false; }
  }

  async loadUsers() {
    const selected = this.$("#admin-detail-user").value;
    const checked = new Set(this.selectedUsers());
    const data = await this.api("/api/admin/users"); this.users = data.users;
    const e = this.escapeHtml;
    this.$("#admin-user-rows").innerHTML = this.users.map((user) => `<tr><td>${e(user.displayName)}<small>${e(user.username)} · ${user.role === "admin" ? "Admin" : "Member"}</small></td><td>${user.active ? "Active" : "Disabled"}${user.mustChangePassword ? "<small>Password change required on first sign-in</small>" : ""}</td><td><strong>${user.completed} / ${user.assigned}</strong><small>OK ${user.ok} · Issue ${user.problem} · Manual Correction ${user.manual||0} · Needs Re-review ${user.stale}</small></td><td>${user.reviewed}<small>Manual Correction ${user.corrected||0}</small></td><td><button class="button ghost compact" data-user-action="view" data-id="${user.id}">View Reviews</button>${user.role !== "admin" ? `<button class="button ghost compact" data-user-action="reset" data-id="${user.id}">Reset Password</button><button class="button ghost compact" data-user-action="toggle" data-id="${user.id}">${user.active ? "Disable" : "Enable"}</button>` : ""}</td></tr>`).join("");
    this.$("#admin-assignees").innerHTML = this.users.filter((user) => user.active).map((user) => `<label><input type="checkbox" value="${user.id}" ${checked.has(user.id) ? "checked" : ""}>${e(user.displayName)} <small>(${e(user.username)})</small></label>`).join("");
    this.$("#admin-detail-user").innerHTML = this.users.map((user) => `<option value="${user.id}">${e(user.displayName)} · ${e(user.username)}</option>`).join("") + `<option value="legacy">Legacy records (${data.legacyCount}, no username)</option>`;
    if (selected === "legacy" || this.users.some((user) => String(user.id) === selected)) this.$("#admin-detail-user").value = selected;
    this.renderCandidates();
  }

  renderFilters() {
    const groups = this.getIndex()?.groups || [];
    const e = this.escapeHtml;
    for (const field of ["sourceId", "case", "poseSource", "method", "sourceGroup", "frameCount"]) {
      const select = this.$(`#admin-filter-${field}`); const prior = select.value;
      const values = [...new Set(groups.map((group) => String(group[field])))].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
      const label = (value) => field === "sourceId" ? this.getIndex().sources.find((source) => source.id === value)?.name || value : value;
      select.innerHTML = '<option value="">All</option>' + values.map((value) => `<option value="${e(value)}">${e(label(value))}</option>`).join("");
      if (values.includes(prior)) select.value = prior;
    }
    this.renderCandidates();
  }

  candidates() {
    return (this.getIndex()?.groups || []).filter((group) => group.evaluation?.predictionId && group.evaluation?.groundTruthId)
      .filter((group) => ["sourceId", "case", "poseSource", "method", "sourceGroup", "frameCount"].every((field) => !this.$(`#admin-filter-${field}`).value || String(group[field]) === this.$(`#admin-filter-${field}`).value));
  }

  selectedUsers() { return [...this.$("#admin-assignees").querySelectorAll("input:checked")].map((input) => Number(input.value)); }

  renderCandidates() {
    const groups = this.candidates(), users = this.selectedUsers();
    this.$("#admin-candidate-count").textContent = `${groups.length} filtered groups · ${users.length} selected users`;
    this.$("#admin-candidate-preview").textContent = groups.slice(0, 8).map((group) => `${group.case} / ${group.poseSource} / ${group.method} / ${group.sourceGroup} / ${group.frameLabel}`).join("\n") + (groups.length > 8 ? `\n...and ${groups.length - 8} more groups` : "");
    this.$("#admin-assign").disabled = this.assigning || !groups.length || !users.length;
    this.$("#admin-unassign").disabled = this.assigning || !groups.length || !users.length;
  }

  assign(method) {
    this.run(async () => {
      const groupIds = this.candidates().map((group) => group.id), userIds = this.selectedUsers();
      if (!groupIds.length || !userIds.length || this.assigning) return;
      this.assigning = true; this.renderCandidates();
      try { await this.api("/api/admin/assignments", { method, body: JSON.stringify({ groupIds, userIds }) }); this.toast(method === "POST" ? `Assigned ${groupIds.length} groups to ${userIds.length} user(s)` : "Assignments removed; existing reviews preserved"); await this.loadUsers(); await this.loadItems(); }
      finally { this.assigning = false; this.renderCandidates(); }
    });
  }

  credentials(username, password) {
    this.$("#admin-credential-text").textContent = `Username: ${username}\nTemporary Password: ${password}`;
    this.$("#admin-credentials").showModal();
  }

  async loadItems() {
    const user = this.$("#admin-detail-user").value;
    if (!user) return;
    const generation = ++this.generation;
    this.$("#admin-detail-scope").disabled = user === "legacy";
    const data = await this.api(user === "legacy" ? "/api/admin/legacy-reviews" : `/api/admin/users/${encodeURIComponent(user)}/reviews?scope=${this.$("#admin-detail-scope").value}`);
    if (generation !== this.generation) return;
    this.items = data.items; this.page = 0; this.renderItems();
  }

  renderItems() {
    const e = this.escapeHtml, status = this.$("#admin-detail-status").value, query = this.$("#admin-detail-search").value.trim().toLowerCase();
    const filtered = this.items.filter((item) => !status || (status === "stale" ? item.stale : status === "unchecked" ? item.status === "unchecked" || item.stale : item.status === status && !item.stale))
      .filter((item) => !query || `${item.group.case} ${item.group.poseSource} ${item.group.method} ${item.group.sourceGroup}`.toLowerCase().includes(query));
    const pages = Math.max(1, Math.ceil(filtered.length / 50)); this.page = Math.max(0, Math.min(this.page, pages - 1));
    this.$("#admin-detail-rows").innerHTML = filtered.slice(this.page * 50, (this.page + 1) * 50).map((item) => {
      const group = item.group, label = item.stale ? "Needs Re-review" : ({ ok: "OK", problem: "Issue", unchecked: "Unchecked", manual: "Manual Correction" }[item.status]);
      const correction=item.correctionId||item.latestCorrectionId;
      const correctionLinks=correction?`<small><a href="/?mode=alignment-review&group=${encodeURIComponent(item.groupId)}&openCorrection=${encodeURIComponent(correction)}&correctionUser=${item.correctionUserId}" target="_blank" rel="noopener">View Correction ↗</a> · <a href="/api/mesh-corrections/${encodeURIComponent(correction)}/download" download>Download PLY</a></small>`:"";
      return `<tr><td>${e(group.case)}<small>${e(group.poseSource || "-")} / ${e(group.method || "-")}</small></td><td>${e(group.sourceGroup || "-")}<small>${e(group.frameLabel || "-")}</small></td><td class="admin-status-${item.stale ? "unchecked" : item.status}">${label}${item.assigned ? "<small>Assigned</small>" : ""}</td><td>${item.updatedAt ? e(new Date(item.updatedAt).toLocaleString()) : "-"}</td><td>${group.missing ? "Missing" : `<a href="/?mode=alignment-review&group=${encodeURIComponent(item.groupId)}" target="_blank" rel="noopener">View Overlay ↗</a>`}${correctionLinks}</td></tr>`;
    }).join("") || '<tr><td colspan="5" class="admin-help">No matching reviews or tasks.</td></tr>';
    this.$("#admin-detail-page").textContent = `${filtered.length} groups · Page ${this.page + 1} / ${pages}`;
    this.$("#admin-detail-previous").disabled = this.page === 0; this.$("#admin-detail-next").disabled = this.page >= pages - 1;
  }
}
