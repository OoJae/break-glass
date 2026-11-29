/**
 * What the model shelf holds, pinned (BUILD_SPEC §4.5). Every byte fetched into the shelf is checked against these.
 * MEASURED 2026-11-29 10:25 UTC from the laptop: the release asset's size and digest from the GitHub API (the same values
 * W2 pinned for the glass's registry phase), and the registry manifest's bytes, sha256 and layers.
 */
export const OLLAMA_VERSION = "0.40.19";
export const RUNTIME_RELEASE = {
  url: `https://github.com/ollama/ollama/releases/download/v${OLLAMA_VERSION}/ollama-linux-amd64.tar.zst`,
  bytes: 1_649_689_331,
  sha256: "8eb99f9dd91c82f4c51a2c891415bfbdf07bd43f627d82514c47dfd613d2070f",
} as const;

export const MODEL_ID = "qwen3:4b-instruct";
/** GET with Accept: application/vnd.docker.distribution.manifest.v2+json. 859 B. */
export const MODEL_MANIFEST = {
  url: "https://registry.ollama.ai/v2/library/qwen3/manifests/4b-instruct",
  sha256: "0edcdef34593eac1aa2be9c7d06c432dcf81945adca5eca2f27662c18f168ba0",
  /** Where Ollama looks for it under OLLAMA_MODELS. */
  path: "models/manifests/registry.ollama.ai/library/qwen3/4b-instruct",
} as const;
export const BLOB_URL = (digest: string) => `https://registry.ollama.ai/v2/library/qwen3/blobs/${digest}`;
export const MANIFEST_ACCEPT = "application/vnd.docker.distribution.manifest.v2+json";

/**
 * The shelf's egress window on bg-door: the release (github.com, which redirects to its asset hosts), the registry and
 * R2, where blob GETs redirect (MEASURED, BUILD_SPEC §10). Everything else stays denied. Open only while the door
 * service is stopped; DOOR_EGRESS is put back in a finally.
 */
export const SHELF_EGRESS = [
  { domain: "api.sprites.dev", action: "allow" },
  { domain: "github.com", action: "allow" },
  { domain: "release-assets.githubusercontent.com", action: "allow" },
  { domain: "objects.githubusercontent.com", action: "allow" },
  { domain: "registry.ollama.ai", action: "allow" },
  { domain: "*.r2.cloudflarestorage.com", action: "allow" },
  { domain: "*", action: "deny" },
] as const;

/** Archive members kept: bin/ollama and the libraries directly in lib/ollama/ (the GPU backends are in subfolders). */
export const RUNTIME_TAR_EXCLUDES: readonly string[] = ["lib/ollama/*/*", "./lib/ollama/*/*"];
