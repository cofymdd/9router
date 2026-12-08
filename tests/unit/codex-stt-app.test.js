import { it, expect, vi, beforeEach, afterAll } from "vitest";
const mocks = vi.hoisted(() => ({
  get: vi.fn(), refresh: vi.fn(), core: vi.fn(), clear: vi.fn(), mark: vi.fn(), access: vi.fn(), proxy: vi.fn(),
}));
vi.mock("@/sse/services/auth.js", () => ({ extractApiKey: () => null, isValidApiKey: vi.fn(), getProviderCredentials: mocks.get, clearAccountError: mocks.clear, markAccountUnavailable: mocks.mark }));
vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({}), getCustomModels: async () => [] }));
vi.mock("@/sse/services/model.js", () => ({ getModelInfo: async () => ({ provider: "codex", model: "transcribe" }) }));
vi.mock("@/sse/services/keyAccess.js", () => ({ getKeyAccessContext: async () => ({}), enforceKeyAccessResolved: mocks.access }));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ checkAndRefreshToken: mocks.refresh }));
vi.mock("@/lib/network/connectionProxy.js", () => ({ resolveConnectionProxyConfig: mocks.proxy }));
vi.mock("open-sse/handlers/sttCore.js", () => ({ handleSttCore: mocks.core }));
import { handleStt } from "@/sse/handlers/stt.js";
const credentials = { authType: "oauth", accessToken: "initial", refreshToken: "refresh", connectionId: "one", providerSpecificData: { workspaceId: "test-account" } };
// custom-server.js stamps these on every loopback request; model that local
// shape here so the handler's remote-gate (which replaces the skipped proxy)
// sees the same trusted peer the production route sees.
const PEER_TOKEN = "codex-stt-app-local-peer";
function request() {
  const form = new FormData(); form.set("model", "cx/transcribe"); form.set("file", new File(["test"], "a.wav"));
  return new Request("http://localhost/v1/audio/transcriptions", {
    method: "POST",
    body: form,
    headers: { "x-9r-peer-token": PEER_TOKEN, "x-9r-real-ip": "127.0.0.1" },
  });
}
beforeEach(() => {
  process.env.NINEROUTER_PEER_TOKEN = PEER_TOKEN;
  vi.clearAllMocks(); mocks.get.mockResolvedValue(credentials); mocks.refresh.mockImplementation(async (_provider, creds, options) => ({ ...creds, accessToken: options?.force ? "retried" : "refreshed" }));
  mocks.proxy.mockResolvedValue({ source: "none", strictProxy: false }); mocks.access.mockResolvedValue(null);
  mocks.core.mockResolvedValue({ success: true, response: Response.json({ text: "hello" }) });
});
afterAll(() => {
  delete process.env.NINEROUTER_PEER_TOKEN;
});
it("refreshes shared OAuth credentials and passes resolved proxy and cancellation through the existing STT handler", async () => {
  const req = request(); const response = await handleStt(req);
  expect(response.status).toBe(200);
  expect(mocks.refresh).toHaveBeenCalledWith("codex", credentials);
  expect(mocks.core.mock.calls[0][0]).toMatchObject({ credentials: { accessToken: "refreshed" }, signal: req.signal, proxyOptions: { source: "none" } });
  expect(mocks.clear).toHaveBeenCalled();
});
it("preserves repeated form fields for Codex validation", async () => {
  const req = request();
  const form = await req.formData();
  form.append("model", "cx/transcribe");
  const headers = new Headers(req.headers);
  headers.delete("content-type");
  await handleStt(new Request(req.url, { method: "POST", headers, body: form }));
  expect(mocks.core.mock.calls[0][0].formData.getAll("model")).toEqual(["cx/transcribe", "cx/transcribe"]);
});
it("retries one 401 with persisted forced refresh", async () => {
  mocks.core.mockResolvedValueOnce({ success: false, status: 401, error: "failed" });
  expect((await handleStt(request())).status).toBe(200);
  expect(mocks.refresh).toHaveBeenLastCalledWith("codex", expect.objectContaining({ accessToken: "refreshed" }), { force: true });
  expect(mocks.core).toHaveBeenCalledTimes(2);
});
it("enforces model access before OAuth lookup", async () => {
  mocks.access.mockResolvedValue(new Response("Forbidden", { status: 403 }));
  expect((await handleStt(request())).status).toBe(403); expect(mocks.get).not.toHaveBeenCalled();
});
