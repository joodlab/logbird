using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Threading.Tasks;

namespace Logbird.Tests;

/// <summary>
/// The window a read applied, against a stand-in server: <c>SearchAllAsync</c> keeps the first page's window on every
/// later page, an export states its window, and stored events carry typed client and location details.
/// </summary>
public class ReadWindowTests
{
    private const string From = "2026-11-21T08:00:00.000Z";
    private const string To = "2026-11-22T08:00:00.000Z";
    private const string Window = "\"range\":{\"from\":\"" + From + "\",\"to\":\"" + To + "\"},";

    private static string Event(string id, string context = "")
        => "{\"id\":\"" + id + "\",\"projectId\":\"prj_1\",\"timestamp\":\"2026-11-21T09:00:00.000Z\",\"receivedAt\":\"2026-11-21T09:00:01.000Z\","
            + "\"environment\":\"\",\"action\":\"invoice.updated\",\"category\":\"invoice\",\"outcome\":\"success\",\"severity\":\"info\","
            + "\"description\":\"\",\"actor\":null,\"impersonator\":null,\"executor\":null,\"tenant\":null,\"source\":null,\"targets\":[],\"changes\":[],"
            + "\"context\":{\"operationId\":\"\",\"parentEventId\":\"\",\"requestId\":\"\",\"traceId\":\"\",\"ip\":\"\",\"userAgent\":\"\"" + context + "},"
            + "\"attributes\":{},\"conformance\":50,\"schemaVersion\":\"\",\"sdk\":\"\"}";

    private static string Page(string id, string? next, string window = Window)
        => "{\"data\":[" + Event(id) + "],\"nextCursor\":" + (next is null ? "null" : "\"" + next + "\"") + ",\"total\":3," + window + "\"tookMs\":1}";

    private static FakeServer Pages(params string[] pages)
    {
        var server = new FakeServer();
        foreach (var page in pages)
        {
            server.Then(_ => FakeServer.Json(HttpStatusCode.OK, page));
        }

        return server;
    }

    private static LogbirdReadClient Reader(FakeServer server)
        => new(new LogbirdReadOptions { Endpoint = new Uri("https://audit.example.invalid"), ReadKey = "lb_read_fictional" }, new HttpClient(server));

    private static string[] Queries(FakeServer server) => server.Requests.Select(r => r.Request.RequestUri!.Query).ToArray();

    private static async Task<List<string>> Ids(IAsyncEnumerable<StoredEvent> events)
    {
        var ids = new List<string>();
        await foreach (var e in events)
        {
            ids.Add(e.Id);
        }

        return ids;
    }

    // ---------------------------------------------------------------- SearchAllAsync keeps page one's window

    [Fact]
    public async Task SearchAll_sends_the_first_pages_window_on_every_later_page()
    {
        var server = Pages(Page("evt_1", "c2"), Page("evt_2", "c3"), Page("evt_3", null));
        using var reader = Reader(server);

        var ids = await Ids(reader.SearchAllAsync(new EventSearch { Query = "action:invoice.*", Limit = 1, Order = SortOrder.Ascending }));

        Assert.Equal(["evt_1", "evt_2", "evt_3"], ids);
        Assert.Equal(
            [
                "?q=action%3Ainvoice.%2A&limit=1&order=asc",
                "?from=2026-11-21T08%3A00%3A00.000Z&to=2026-11-22T08%3A00%3A00.000Z&q=action%3Ainvoice.%2A&cursor=c2&limit=1&order=asc",
                "?from=2026-11-21T08%3A00%3A00.000Z&to=2026-11-22T08%3A00%3A00.000Z&q=action%3Ainvoice.%2A&cursor=c3&limit=1&order=asc",
            ],
            Queries(server));
    }

    [Fact]
    public async Task SearchAll_pins_the_window_the_server_applied_not_the_one_asked_for()
    {
        // The server holds bounds to what the store can hold; later pages carry the bounds it reported.
        const string held = "\"range\":{\"from\":\"1900-01-01T00:00:00.000Z\",\"to\":\"" + To + "\"},";
        var server = Pages(Page("evt_1", "c2", held), Page("evt_2", null, held));
        using var reader = Reader(server);

        await Ids(reader.SearchAllAsync(new EventSearch { From = new DateTimeOffset(1500, 1, 1, 0, 0, 0, TimeSpan.Zero) }));

        Assert.Equal(
            ["?from=1500-01-01T00%3A00%3A00.000Z", "?from=1900-01-01T00%3A00%3A00.000Z&to=2026-11-22T08%3A00%3A00.000Z&cursor=c2"],
            Queries(server));
    }

    [Fact]
    public async Task SearchAll_stops_when_a_later_page_reports_another_window()
    {
        const string moved = "\"range\":{\"from\":\"2026-11-21T08:00:05.000Z\",\"to\":\"2026-11-22T08:00:05.000Z\"},";
        var server = Pages(Page("evt_1", "c2"), Page("evt_2", "c3", moved), Page("evt_3", null));
        using var reader = Reader(server);
        var ids = new List<string>();

        var error = await Assert.ThrowsAsync<LogbirdApiException>(async () =>
        {
            await foreach (var e in reader.SearchAllAsync())
            {
                ids.Add(e.Id);
            }
        });

        Assert.Equal("window_unverified", error.Code);
        Assert.Null(error.StatusCode);
        Assert.Equal(["evt_1"], ids);
        Assert.Equal(2, server.Requests.Count);
    }

    [Fact]
    public async Task SearchAll_reads_a_server_that_reports_no_window_as_before()
    {
        var server = Pages(Page("evt_1", "c2", string.Empty), Page("evt_2", null, string.Empty));
        using var reader = Reader(server);
        var to = new DateTimeOffset(2026, 11, 22, 8, 0, 0, TimeSpan.Zero);

        Assert.Equal(["evt_1", "evt_2"], await Ids(reader.SearchAllAsync(new EventSearch { To = to })));

        Assert.Equal(["?to=2026-11-22T08%3A00%3A00.000Z", "?to=2026-11-22T08%3A00%3A00.000Z&cursor=c2"], Queries(server));
    }

    [Fact]
    public async Task SearchAll_keeps_the_pinned_window_when_a_later_page_reports_none()
    {
        // A mixed deployment: the second page comes from a server that does not state its window, but was sent the bounds.
        var server = Pages(Page("evt_1", "c2"), Page("evt_2", "c3", string.Empty), Page("evt_3", null));
        using var reader = Reader(server);

        Assert.Equal(["evt_1", "evt_2", "evt_3"], await Ids(reader.SearchAllAsync()));

        Assert.Equal("?from=2026-11-21T08%3A00%3A00.000Z&to=2026-11-22T08%3A00%3A00.000Z&cursor=c3", Queries(server).Last());
    }

    [Fact]
    public async Task SearchAll_leaves_the_callers_search_unchanged()
    {
        var server = Pages(Page("evt_1", "c2"), Page("evt_2", null));
        using var reader = Reader(server);
        var search = new EventSearch { Limit = 1 };

        await Ids(reader.SearchAllAsync(search));

        Assert.Null(search.From);
        Assert.Null(search.To);
        Assert.Null(search.Cursor);
    }

    // ---------------------------------------------------------------- export states its window

    private static FakeServer Export(string body, params (string Name, string Value)[] headers)
        => new()
        {
            Fallback = request =>
            {
                if (request.Request.RequestUri!.AbsolutePath == "/openapi.json")
                {
                    return Task.FromResult(FakeServer.Json(HttpStatusCode.OK, "{\"info\":{\"version\":\"0.6.0\"}}"));
                }

                var response = new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "text/csv") };
                foreach (var (name, value) in headers)
                {
                    response.Headers.TryAddWithoutValidation(name, value);
                }

                return Task.FromResult(response);
            },
        };

    [Fact]
    public async Task An_export_returns_the_window_the_server_applied()
    {
        const string csv = "id,action\nevt_1,invoice.updated\n";
        var server = Export(csv, ("X-Logbird-Range-From", From), ("X-Logbird-Range-To", To));
        using var reader = Reader(server);
        using var file = new MemoryStream();

        var result = await reader.ExportWithRangeAsync(new ExportQuery(ExportFormat.Csv) { Query = "action:invoice.*" }, file);

        Assert.Equal(Encoding.UTF8.GetByteCount(csv), result.BytesWritten);
        Assert.Equal(From, result.Range!.From);
        Assert.Equal(To, result.Range.To);
        Assert.Equal(csv, Encoding.UTF8.GetString(file.ToArray()));
        Assert.Equal("?q=action%3Ainvoice.%2A&format=csv", server.Requests.Single(r => r.Request.RequestUri!.AbsolutePath == "/v1/export").Request.RequestUri!.Query);
    }

    [Fact]
    public async Task An_export_from_a_server_that_states_no_window_returns_none()
    {
        using var reader = Reader(Export("id\n"));
        using var file = new MemoryStream();

        var result = await reader.ExportWithRangeAsync(new ExportQuery(ExportFormat.Csv), file);

        Assert.Null(result.Range);
        Assert.Equal(3, result.BytesWritten);
    }

    [Theory]
    [InlineData(From, null)]
    [InlineData(null, To)]
    [InlineData("2026-11-21", To)]
    [InlineData("2026-11-21T08:00:00+00:00", To)]
    [InlineData(To, From)]
    [InlineData(From, From)]
    [InlineData("", To)]
    public async Task An_export_with_a_window_that_cannot_be_read_writes_nothing(string? from, string? to)
    {
        var headers = new List<(string, string)>();
        if (from is not null)
        {
            headers.Add(("X-Logbird-Range-From", from));
        }

        if (to is not null)
        {
            headers.Add(("X-Logbird-Range-To", to));
        }

        using var reader = Reader(Export("id\nevt_1\n", headers.ToArray()));
        using var file = new MemoryStream();

        var error = await Assert.ThrowsAsync<LogbirdApiException>(() => reader.ExportWithRangeAsync(new ExportQuery(ExportFormat.Csv), file));

        Assert.Equal("invalid_response", error.Code);
        Assert.Equal(0, file.Length);
    }

    [Fact]
    public async Task An_export_with_a_repeated_window_header_writes_nothing()
    {
        using var reader = Reader(Export("id\n", ("X-Logbird-Range-From", From), ("X-Logbird-Range-From", "2026-11-20T08:00:00.000Z"), ("X-Logbird-Range-To", To)));
        using var file = new MemoryStream();

        var error = await Assert.ThrowsAsync<LogbirdApiException>(() => reader.ExportWithRangeAsync(new ExportQuery(ExportFormat.Csv), file));

        Assert.Equal("invalid_response", error.Code);
        Assert.Equal(0, file.Length);
    }

    [Fact]
    public async Task The_byte_count_export_is_unchanged_and_ignores_the_window_headers()
    {
        // The existing method keeps its result and never fails on headers it does not return.
        using var stated = Reader(Export("id\nevt_1\n", ("X-Logbird-Range-From", From), ("X-Logbird-Range-To", To)));
        using var unreadable = Reader(Export("id\nevt_1\n", ("X-Logbird-Range-From", "yesterday")));
        using var first = new MemoryStream();
        using var second = new MemoryStream();

        long written = await stated.ExportAsync(new ExportQuery(ExportFormat.Csv), first);

        Assert.Equal(9, written);
        Assert.Equal(9, await unreadable.ExportAsync(new ExportQuery(ExportFormat.Csv), second));
        Assert.Equal(9, second.Length);
    }

    [Fact]
    public async Task An_export_with_a_window_keeps_the_servers_error_code()
    {
        var server = new FakeServer
        {
            Fallback = request => Task.FromResult(request.Request.RequestUri!.AbsolutePath == "/openapi.json"
                ? FakeServer.Json(HttpStatusCode.OK, "{\"info\":{\"version\":\"0.6.0\"}}")
                : FakeServer.Json((HttpStatusCode)422, "{\"error\":{\"code\":\"masked_export\",\"message\":\"fictional\"}}")),
        };
        using var reader = Reader(server);
        using var file = new MemoryStream();

        var error = await Assert.ThrowsAsync<LogbirdApiException>(() => reader.ExportWithRangeAsync(new ExportQuery(ExportFormat.JsonlEvidence), file));

        Assert.Equal("masked_export", error.Code);
        Assert.Equal(0, file.Length);
    }

    // ---------------------------------------------------------------- typed client and location on stored events

    [Fact]
    public async Task Stored_events_carry_typed_client_and_location_details()
    {
        const string enriched = ",\"client\":{\"browser\":{\"name\":\"Firefox\",\"version\":\"129.0\"},\"os\":{\"name\":\"Linux\"},\"device\":\"desktop\"},"
            + "\"geo\":{\"country\":\"SA\",\"region\":\"Riyadh Region\",\"city\":\"Riyadh\"}";
        const string partial = ",\"client\":{\"device\":\"bot\"},\"geo\":{\"country\":\"TN\"}";
        var page = "{\"data\":[" + Event("evt_1", enriched) + "," + Event("evt_2", partial) + "," + Event("evt_3") + "],\"nextCursor\":null,\"total\":3,\"tookMs\":1}";
        var detail = "{\"event\":" + Event("evt_1", enriched) + ",\"payload\":{},\"parents\":[" + Event("evt_2", partial) + "],\"childCount\":0,\"operationSize\":1}";
        var server = Pages(page, detail);
        using var reader = Reader(server);

        var events = (await reader.SearchAsync()).Events;

        var full = events[0].Context;
        Assert.Equal(("Firefox", "129.0"), (full.Client!.Browser!.Name, full.Client.Browser.Version));
        Assert.Equal(("Linux", null), (full.Client.Os!.Name, full.Client.Os.Version));
        Assert.Equal("desktop", full.Client.Device);
        Assert.Equal(("SA", "Riyadh Region", "Riyadh"), (full.Geo!.Country, full.Geo.Region, full.Geo.City));

        // Every member is optional: what the server left out reads as null, never as an empty object.
        var some = events[1].Context;
        Assert.Null(some.Client!.Browser);
        Assert.Null(some.Client.Os);
        Assert.Equal("bot", some.Client.Device);
        Assert.Equal(("TN", null, null), (some.Geo!.Country, some.Geo.Region, some.Geo.City));
        Assert.Null(events[2].Context.Client);
        Assert.Null(events[2].Context.Geo);

        var read = await reader.GetEventAsync("evt_1");
        Assert.Equal("Riyadh", read!.Event.Context.Geo!.City);
        Assert.Equal("Firefox", read.Event.Context.Client!.Browser!.Name);
        Assert.Equal("bot", read.Parents.Single().Context.Client!.Device);
        Assert.Equal("TN", read.Parents.Single().Context.Geo!.Country);
    }

    [Theory]
    [InlineData(",\"geo\":\"SA\"")]
    [InlineData(",\"geo\":{\"country\":7}")]
    [InlineData(",\"client\":{\"browser\":\"Firefox\"}")]
    [InlineData(",\"client\":{\"device\":{\"kind\":\"desktop\"}}")]
    public async Task Client_or_location_details_of_another_shape_are_refused(string context)
    {
        using var reader = Reader(Pages("{\"data\":[" + Event("evt_1", context) + "],\"nextCursor\":null,\"total\":1,\"tookMs\":1}"));

        var error = await Assert.ThrowsAsync<LogbirdApiException>(() => reader.SearchAsync());

        Assert.Equal("invalid_response", error.Code);
    }
}
