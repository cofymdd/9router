export default {
  id: "audio-cpp",
  alias: "audio-cpp",
  category: "apikey",
  display: {
    name: "audio.cpp",
    icon: "cloud",
    textIcon: "AC",
    website: "https://github.com/0xShug0/audio.cpp",
  },
  apiKeyOptionalWith: "baseUrl",
  serviceKinds: ["tts", "stt"],
  models: [],
  ttsConfig: { authType: "apikey", format: "audio-cpp", streaming: true },
  sttConfig: { authType: "apikey", format: "audio-cpp" },
};
