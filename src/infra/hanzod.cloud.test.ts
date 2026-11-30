import { resolveHanzoCloudOrigin, DEFAULT_HANZOD_CLOUD_ORIGIN } from "./hanzod.js";

describe("Hanzo Cloud origin resolution", () => {
  it("uses the default cloud origin when no env var is set", () => {
    const result = resolveHanzoCloudOrigin({});
    expect(result).toBe(DEFAULT_HANZOD_CLOUD_ORIGIN);
  });

  it("honors HANZO_CLOUD_URL env variable and normalises trailing slashes", () => {
    const env = { HANZO_CLOUD_URL: "http://127.0.0.1:8080/v1/" };
    const result = resolveHanzoCloudOrigin(env);
    expect(result).toBe("http://127.0.0.1:8080/v1");
  });

  it("falls back to default when the env variable is malformed", () => {
    const env = { HANZO_CLOUD_URL: "not-a-url" };
    const result = resolveHanzoCloudOrigin(env);
    expect(result).toBe(DEFAULT_HANZOD_CLOUD_ORIGIN);
  });
});