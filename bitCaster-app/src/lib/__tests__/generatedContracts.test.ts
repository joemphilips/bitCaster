import { describe, expect, it } from "vitest";

const appApi = "../../generated/api.ts";
const sdkApi = "../../../../bitcaster-client-sdk/src/generated/api.ts";
const csharpApi = "../../../../BitCaster.MatchingEngine.Contracts/Generated/ApiContracts.g.cs";

const generatedFiles = import.meta.glob(
  [
    "../../generated/api.ts",
    "../../../../bitcaster-client-sdk/src/generated/api.ts",
    "../../../../BitCaster.MatchingEngine.Contracts/Generated/ApiContracts.g.cs",
  ],
  { eager: true, query: "?raw", import: "default" },
) as Record<string, string>;

function expectNames(source: string, names: readonly string[]): void {
  expect(names.filter((name) => !source.includes(name))).toEqual([]);
}

describe("contract regeneration outputs", () => {
  it("keeps both generated clients present", () => {
    expect(generatedFiles[appApi]).toBeTruthy();
    expect(generatedFiles[sdkApi]).toBeTruthy();
    expect(generatedFiles[csharpApi]).toBeTruthy();
  });

  // The market chat contract comes before its engine and clients. Each
  // generated output must carry it, so that later phases build against it.
  it.each([appApi, sdkApi])("carries the market chat contract in %s", (path) => {
    expectNames(generatedFiles[path], [
      "getMarketChat",
      "sendMarketChatMessage",
      "hideMarketChatMessage",
      "pinMarketChatMessage",
      "unpinMarketChatMessage",
      "hideMarketComment",
      "changeMarketChatMute",
      "MarketChatMessage",
      "tradeValueSubunits",
      "MarketChatScoreRequiredProblem",
      "operatorSubjects",
    ]);
  });

  // The passkey wrap and vault documents use the recovery index routes. Both
  // clients carry the request keys and the version rule of each class.
  it.each([appApi, sdkApi])(
    "describes the passkey documents of the recovery index routes in %s",
    (path) => {
      expectNames(generatedFiles[path], [
        "one passkey wrap document for each passkey, and one passkey vault document for each vault",
        "from the passkey for a passkey wrap document, and from the vault key for a passkey vault document",
        "This rule applies to each class.",
        "The document classes share each limit.",
      ]);
    },
  );

  it("carries the market chat DTOs in the C# contracts", () => {
    expectNames(generatedFiles[csharpApi], [
      "class MarketChatMessage",
      "class MarketChatRoomResponse",
      "OperatorSubjects",
      "class SendMarketChatMessageRequest",
      "class ChangeMarketChatMuteRequest",
      "TradeValueSubunits",
      "class MarketChatScoreRequiredProblem",
    ]);
  });
});
