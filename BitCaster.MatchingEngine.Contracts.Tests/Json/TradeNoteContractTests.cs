using System.Reflection;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using BitCaster.MatchingEngine.Contracts.Json;
using Xunit;

namespace BitCaster.MatchingEngine.Contracts.Tests.Json;

/// <summary>
/// The super chat note of an order: the request fields <c>nostrNote</c> and <c>nostrNoteDeletion</c>, the response
/// of <c>GET /api/v1/trade-notes/policy</c>, and the shared vectors in <c>specs/trade-note-vectors.json</c>. The
/// schema cannot state the exact content, the tag values, or the time windows; the server checks them. These tests
/// check the wire shape and the internal consistency of the vector file. The SDK and the server tests check the
/// rendering against the vectors.
/// </summary>
public sealed class TradeNoteContractTests
{
    private const string NoteId = "1111111111111111111111111111111111111111111111111111111111111111";
    private const string Pubkey = "2222222222222222222222222222222222222222222222222222222222222222";
    private const string MarketUrl =
        "https://bitcaster.example/markets/3f8a5c2e9d1b4f6a7c0e2d4b6a8f1c3e5d7b9a0c2e4f6a8b0d2c4e6f8a1b3c5d";

    private static readonly string[] RequestProperties =
        ["comment", "nostrNote", "nostrNoteDeletion", "settlementCapabilityAdmission", "walletId"];

    private static readonly string[] EventProperties = ["content", "createdAt", "id", "kind", "pubkey", "sig", "tags"];

    private static readonly string[] ContentRefusals = ["amount", "title", "comment", "link"];

    private static readonly string[] TimeRefusals = ["note-time", "deletion-time"];

    private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web);

    /// <summary>The strict reader of <see cref="SubmitOrderRequestContractTests"/>.</summary>
    private static readonly JsonSerializerOptions SchemaOptions = new(JsonSerializerDefaults.Web)
    {
        RespectRequiredConstructorParameters = true,
        RespectNullableAnnotations = true,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
    };

    [Fact]
    public void ARequestCarriesTheNoteAndItsDeletionRequestInPlaceOfAComment()
    {
        var request = new SubmitOrderRequest(
            comment: null,
            nostrNote: new NostrTradeNote(
                content: $"I bet 1,000 sats on YES: Title\n\nComment\n\n{MarketUrl}\n#bitCaster",
                createdAt: 1_800_000_000,
                id: NoteId,
                kind: NostrTradeNoteKind._1,
                pubkey: Pubkey,
                sig: new string('3', 128),
                tags: [["r", MarketUrl], ["t", "bitcaster"]]),
            nostrNoteDeletion: new NostrNoteDeletion(
                content: "",
                createdAt: 1_800_000_000,
                id: new string('4', 64),
                kind: NostrNoteDeletionKind._5,
                pubkey: Pubkey,
                sig: new string('5', 128),
                tags: [["e", NoteId], ["k", "1"]]),
            settlementCapabilityAdmission: Admission(),
            walletId: null);

        var body = JsonSerializer.SerializeToNode(request, Options)!.AsObject();

        Assert.Equal(RequestProperties, body.Select(property => property.Key).Order(StringComparer.Ordinal));
        Assert.Null(body["comment"]);
        var note = body["nostrNote"]!.AsObject();
        var deletion = body["nostrNoteDeletion"]!.AsObject();
        Assert.Equal(EventProperties, note.Select(property => property.Key).Order(StringComparer.Ordinal));
        Assert.Equal(EventProperties, deletion.Select(property => property.Key).Order(StringComparer.Ordinal));
        // NIP-01 kinds are JSON numbers, not enum member names.
        Assert.Equal(JsonValueKind.Number, note["kind"]!.GetValueKind());
        Assert.Equal(1, note["kind"]!.GetValue<int>());
        Assert.Equal(JsonValueKind.Number, deletion["kind"]!.GetValueKind());
        Assert.Equal(5, deletion["kind"]!.GetValue<int>());
        Assert.Equal($$"""[["r","{{MarketUrl}}"],["t","bitcaster"]]""", note["tags"]!.ToJsonString());
        Assert.Equal($$"""[["e","{{NoteId}}"],["k","1"]]""", deletion["tags"]!.ToJsonString());

        var read = JsonSerializer.Deserialize<SubmitOrderRequest>(body.ToJsonString(), SchemaOptions)!;
        Assert.Null(read.Comment);
        Assert.Equal(NoteId, read.NostrNote!.Id);
        Assert.Equal(NostrTradeNoteKind._1, read.NostrNote.Kind);
        Assert.Equal(NostrNoteDeletionKind._5, read.NostrNoteDeletion!.Kind);
        Assert.Equal(["e", NoteId], read.NostrNoteDeletion.Tags[0]);
    }

    [Fact]
    public void TheNoteFieldsAreOptionalAndNullable()
    {
        var nullability = new NullabilityInfoContext();
        var type = typeof(SubmitOrderRequest);
        Assert.Equal(
            NullabilityState.Nullable,
            nullability.Create(type.GetProperty(nameof(SubmitOrderRequest.NostrNote))!).ReadState);
        Assert.Equal(
            NullabilityState.Nullable,
            nullability.Create(type.GetProperty(nameof(SubmitOrderRequest.NostrNoteDeletion))!).ReadState);

        // A request of a client that does not know the note fields still reads.
        var body = JsonSerializer.SerializeToNode(
            new SubmitOrderRequest(
                comment: null,
                nostrNote: null,
                nostrNoteDeletion: null,
                settlementCapabilityAdmission: Admission(),
                walletId: null),
            Options)!.AsObject();
        body.Remove("nostrNote");
        body.Remove("nostrNoteDeletion");
        var read = JsonSerializer.Deserialize<SubmitOrderRequest>(body.ToJsonString(), Options)!;
        Assert.Null(read.NostrNote);
        Assert.Null(read.NostrNoteDeletion);
    }

    [Fact]
    public void ThePolicyResponseRequiresEnabledAndRelays()
    {
        var read = JsonSerializer.Deserialize<TradeNotePolicyResponse>(
            """{"enabled":true,"relays":["wss://relay.example"]}""", SchemaOptions)!;
        Assert.True(read.Enabled);
        Assert.Equal(["wss://relay.example"], read.Relays);

        var withoutRelays = Assert.Throws<JsonException>(() =>
            JsonSerializer.Deserialize<TradeNotePolicyResponse>("""{"enabled":false}""", SchemaOptions));
        Assert.Contains("'relays'", withoutRelays.Message, StringComparison.Ordinal);
        Assert.Throws<JsonException>(() =>
            JsonSerializer.Deserialize<TradeNotePolicyResponse>("""{"enabled":false,"relays":null}""", SchemaOptions));
        // additionalProperties: false gives no extension data member, so an unknown member is refused.
        Assert.Throws<JsonException>(() =>
            JsonSerializer.Deserialize<TradeNotePolicyResponse>(
                """{"enabled":false,"relays":[],"other":1}""", SchemaOptions));
    }

    [Fact]
    public void TheVectorTagsAreTheFixedNoteTags()
    {
        var vectors = LoadVectors();
        var url = vectors["marketUrl"]!.GetValue<string>();

        Assert.Equal(MarketUrl, url);
        Assert.Equal($$"""[["r","{{url}}"],["t","bitcaster"]]""", vectors["tags"]!.ToJsonString());
    }

    /// <summary>
    /// Each content vector gives canonical wire inputs and either the exact content or one refusal. A refusal vector
    /// breaks only the rule that it names, so that a test of that rule cannot pass for another reason. The link rule
    /// needs the rendered label, so this test does not check it.
    /// </summary>
    [Fact]
    public void EachContentVectorHasTheNoteShapeOrOneRefusal()
    {
        var vectors = LoadVectors();
        var url = vectors["marketUrl"]!.GetValue<string>();
        var names = new HashSet<string>(StringComparer.Ordinal);
        var sideOptions = EnumOptions<OrderSide>();
        var tokenSideOptions = EnumOptions<TokenSide>();

        foreach (var vector in vectors["contentVectors"]!.AsArray().Select(node => node!.AsObject()))
        {
            var name = vector["name"]!.GetValue<string>();
            Assert.True(names.Add(name), $"Duplicate vector name {name}.");
            Assert.Contains(vector["language"]!.GetValue<string>(), new[] { "en", "ja" });
            JsonSerializer.Deserialize<OrderSide>(vector["side"]!.ToJsonString(), sideOptions);
            JsonSerializer.Deserialize<TokenSide>(vector["tokenSide"]!.ToJsonString(), tokenSideOptions);
            var outcomes = vector["outcomes"]!.AsArray().Select(node => node!.GetValue<string>()).ToArray();
            Assert.Contains(vector["outcomeId"]!.GetValue<string>(), outcomes);

            var bound = vector["boundSubunits"]!.GetValue<long>();
            var title = vector["title"]!.GetValue<string>();
            var comment = vector["comment"]!.GetValue<string>();
            var refusal = vector["refusal"]?.GetValue<string>();
            Assert.Equal(refusal == "amount", bound < 1_000);
            Assert.Equal(refusal == "title", title.Length == 0);
            Assert.Equal(refusal == "comment", comment.Length is < 1 or > 280);
            if (refusal is null)
            {
                var content = vector["content"]!.GetValue<string>();
                Assert.EndsWith($"\n\n{comment}\n\n{url}\n#bitCaster", content, StringComparison.Ordinal);
                Assert.InRange(content.Length, 1, 1_200);
            }
            else
            {
                Assert.Contains(refusal, ContentRefusals);
                Assert.False(vector.ContainsKey("content"), $"Refused vector {name} has content.");
            }
        }

        foreach (var refusal in ContentRefusals)
        {
            Assert.Contains(
                vectors["contentVectors"]!.AsArray(),
                vector => vector!["refusal"]?.GetValue<string>() == refusal);
        }
    }

    [Fact]
    public void EachTimeVectorHasOneKnownResult()
    {
        var vectors = LoadVectors();
        var names = new HashSet<string>(StringComparer.Ordinal);

        foreach (var vector in vectors["timeVectors"]!.AsArray().Select(node => node!.AsObject()))
        {
            var name = vector["name"]!.GetValue<string>();
            Assert.True(names.Add(name), $"Duplicate vector name {name}.");
            vector["engineTime"]!.GetValue<long>();
            vector["noteCreatedAt"]!.GetValue<long>();
            vector["deletionCreatedAt"]!.GetValue<long>();
            Assert.True(vector.ContainsKey("refusal"), $"Time vector {name} has no refusal member.");
            var refusal = vector["refusal"]?.GetValue<string>();
            if (refusal is not null)
            {
                Assert.Contains(refusal, TimeRefusals);
            }
        }
    }

    private static CreateSettlementCapabilityRequest Admission() => new(
        artifact: [1, 2, 3],
        clientOrderId: "client-order-1",
        marketId: $"{new string('c', 64)}-Yes",
        orderIntent: new SettlementOrderIntent(
            amountSubunits: 2_000_000,
            baseAsset: BaseAsset.Sat,
            collateralUnit: CollateralUnit.Msat,
            expiresAt: null,
            maxQuotePaymentSubunits: 1_000_000,
            minimumFillAmountSubunits: 2_000_000,
            minQuotePaymentSubunits: null,
            outcomeId: "Yes",
            price: 500,
            side: OrderSide.Buy,
            timeInForce: SettlementCapabilityTimeInForce.FOK,
            tokenSide: TokenSide.Outcome),
        stageIdempotencyKey: "stage-1");

    private static JsonSerializerOptions EnumOptions<TEnum>()
        where TEnum : struct, Enum
    {
        var options = new JsonSerializerOptions();
        options.Converters.Add(new OpenApiJsonStringEnumConverter<TEnum>());
        return options;
    }

    private static JsonObject LoadVectors() =>
        JsonNode.Parse(File.ReadAllText(Path.Combine(
            AppContext.BaseDirectory, "Vectors", "trade-note-vectors.json")))!.AsObject();
}
