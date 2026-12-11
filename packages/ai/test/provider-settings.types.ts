import { OpenAIChat } from "../src/protocols/openai-chat.js"
import { Provider } from "../src/provider.js"
import { AmazonBedrock } from "../src/providers/amazon-bedrock.js"
import { Anthropic } from "../src/providers/anthropic.js"
import { AssemblyAI } from "../src/providers/assemblyai.js"
import { Azure } from "../src/providers/azure.js"
import { BytePlus } from "../src/providers/byteplus.js"
import { Cartesia } from "../src/providers/cartesia.js"
import { Deepgram } from "../src/providers/deepgram.js"
import { ElevenLabs } from "../src/providers/elevenlabs.js"
import { Groq } from "../src/providers/groq.js"
import { OpenAI } from "../src/providers/openai.js"
import { OpenCode } from "../src/providers/opencode.js"
import { TypeSafeAI } from "../src/providers/typesafe-ai.js"
import { Volcengine } from "../src/providers/volcengine.js"

type Equal<A, B> = [A, B] extends [B, A] ? true : false
type Assert<T extends true> = T

const local = Provider.make({
  id: "local",
  baseURL: "http://localhost:8080/v1",
  auth: Provider.apiKey("LOCAL_API_KEY"),
  apis: { language: OpenAIChat.api },
})

// A provider's settings are its connection settings, its default API's declared options and its own settings.
Groq.groq({ apiKey: "key", baseURL: "https://proxy.test/v1", includeReasoning: true, user: "u" })
AmazonBedrock.amazonBedrock({ region: "us-west-2", profile: "dev", thinking: { type: "adaptive" } })
Azure.azure({ resourceName: "resource", apiVersion: "v1", reasoningEffort: "high" })
OpenAI.openai({ organization: "org", reasoningEffort: "high" })
Anthropic.anthropic({ authToken: "token", effort: "high" })

// Options a provider doesn't declare go in `native`.
Groq.groq({ native: { custom: true } })
local({ native: { temperature: 1 } })

// @ts-expect-error `baseURL` is the setting's name.
Groq.groq({ baseUrl: "https://proxy.test/v1" })
// @ts-expect-error `apiKey` is the setting's name.
OpenAI.openai({ api_key: "sk-test" })
// @ts-expect-error a misspelled own setting is a type error.
AmazonBedrock.amazonBedrock({ regoin: "us-west-2" })
// @ts-expect-error an index signature on the API's options doesn't open the settings.
Anthropic.anthropic({ custom: true })
// @ts-expect-error a provider made from data takes only the keys it declares.
local({ temperature: 1 })
// @ts-expect-error declared options keep their types.
Groq.groq({ includeReasoning: "yes" })
// @ts-expect-error Azure needs `resourceName` or `baseURL`.
Azure.azure({ apiKey: "key" })

// Package paths take settings as config files write them: any other key is sent as a provider option.
Groq.model("openai/gpt-oss-120b", { includeReasoning: true, custom: { nested: true } })
AmazonBedrock.model("anthropic.claude-sonnet-4-5", { region: "us-east-1", custom: true })
OpenAI.model("gpt-5.4", { api_key: "still a provider option here" })
// @ts-expect-error declared keys keep their types at package paths too.
Groq.model("openai/gpt-oss-120b", { includeReasoning: "yes" })
// @ts-expect-error package paths keep required settings.
Azure.model("deployment", { apiKey: "key" })

// `Settings` is derived from the provider function, so nothing is declared twice.
type GroqSettings = Assert<Equal<Groq.Settings, Provider.SettingsOf<typeof Groq.groq>>>
type GroqOptions = Assert<Equal<Groq.Settings["includeReasoning"], boolean | undefined>>
type BedrockOwn = Assert<Equal<AmazonBedrock.Settings["region"], string | undefined>>
// Naming an API swaps in its options: Mantle Messages has Messages' `effort` but not Converse's `guardrail`.
type MantleMessages = Assert<
  Equal<"guardrail" extends keyof AmazonBedrock.MantleMessagesSettings ? true : false, false>
>
type MantleEffort = Assert<Equal<"effort" extends keyof AmazonBedrock.MantleMessagesSettings ? true : false, true>>
type MantleOwn = Assert<Equal<AmazonBedrock.MantleMessagesSettings["profile"], string | undefined>>

void (true satisfies GroqSettings)
void (true satisfies GroqOptions)
void (true satisfies BedrockOwn)
void (true satisfies MantleMessages)
void (true satisfies MantleEffort)
void (true satisfies MantleOwn)

// Media-only and multi-API providers also export `Settings` derived from their provider function.
type AssemblyAISettings = Assert<Equal<AssemblyAI.Settings, Provider.SettingsOf<typeof AssemblyAI.assemblyai>>>
type BytePlusSettings = Assert<Equal<BytePlus.Settings, Provider.SettingsOf<typeof BytePlus.byteplus>>>
type CartesiaSettings = Assert<Equal<Cartesia.Settings, Provider.SettingsOf<typeof Cartesia.cartesia>>>
type DeepgramSettings = Assert<Equal<Deepgram.Settings, Provider.SettingsOf<typeof Deepgram.deepgram>>>
type ElevenLabsSettings = Assert<Equal<ElevenLabs.Settings, Provider.SettingsOf<typeof ElevenLabs.elevenlabs>>>
type OpenCodeSettings = Assert<Equal<OpenCode.Settings, Provider.SettingsOf<typeof OpenCode.opencode>>>
type TypeSafeAISettings = Assert<Equal<TypeSafeAI.Settings, Provider.SettingsOf<typeof TypeSafeAI.typesafeAI>>>
type VolcengineSettings = Assert<Equal<Volcengine.Settings, Provider.SettingsOf<typeof Volcengine.volcengine>>>

void (true satisfies AssemblyAISettings)
void (true satisfies BytePlusSettings)
void (true satisfies CartesiaSettings)
void (true satisfies DeepgramSettings)
void (true satisfies ElevenLabsSettings)
void (true satisfies OpenCodeSettings)
void (true satisfies TypeSafeAISettings)
void (true satisfies VolcengineSettings)
