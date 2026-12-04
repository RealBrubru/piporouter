// Disabled in PipoRouter until a supported service integration is available.
export async function fetchEdgeTtsVoices() {
  throw new Error("Edge TTS is unavailable in PipoRouter.");
}

export default {
  noAuth: true,
  async synthesize() {
    throw new Error("Edge TTS is unavailable in PipoRouter.");
  },
};
