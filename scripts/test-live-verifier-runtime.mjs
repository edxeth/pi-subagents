// Opt-in check of the real verifier runtime: provisions llm-verifier from PyPI
// (uv, or python3 -m venv) into temp dirs and runs the runner contract that
// `npm test` runs on the fake runtime, plus the runner's own cache inspection.
// Needs network, python3, and uv or the venv module. No model call; the real
// DeepSeek probe runs only when DEEPSEEK_API_KEY is set.
import { registerVerifierRuntimeLiveSuites } from "../test/vf/verifier-runtime-live.ts";

registerVerifierRuntimeLiveSuites();
