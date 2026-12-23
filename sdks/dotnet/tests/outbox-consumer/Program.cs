// A fictional library that lends books, built on the packed Logbird packages and a real PostgreSQL. One request changes a
// loan and stores its audit event in one transaction, another rolls back, and the hosted worker delivers what was
// committed to an in-process stand-in for Logbird. It works in a schema of its own, drops it, and exits 1 on any failure.
using System;
using System.Collections.Concurrent;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Logbird;
using Logbird.AspNetCore;
using Logbird.EntityFrameworkCore;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

CheckPackages();

var connectionString = Environment.GetEnvironmentVariable("LOGBIRD_IT_POSTGRES");
if (string.IsNullOrEmpty(connectionString))
{
    throw new InvalidOperationException("Set LOGBIRD_IT_POSTGRES to an Npgsql connection string of a disposable database.");
}

var logbird = new StandIn();
var builder = WebApplication.CreateBuilder();
builder.Logging.ClearProviders();
builder.WebHost.UseUrls("http://127.0.0.1:0");
builder.Services.AddDbContext<LibraryContext>(options => options.UseNpgsql(connectionString));
builder.Services.AddLogbird(options => options.Enabled = false); // For the request context only. Events go through the outbox.
builder.Services.AddLogbirdOutbox<LibraryContext>(options =>
{
    options.Endpoint = new Uri("https://audit.example.invalid");
    options.IngestKey = "lb_ingest_fictional";
    options.Name = "library";
    options.HttpClient = new HttpClient(logbird);
});
builder.Services.AddLogbirdOutboxWorker<LibraryContext>();
await using var app = builder.Build();
app.UseLogbird();
app.MapPost("/loans/{book}/{copies:int}", async (string book, int copies, LibraryContext db, AuditOutbox<LibraryContext> outbox, IAuditLog audit) =>
{
    var loan = new Loan { Book = book, Copies = copies };
    db.Add(loan);
    outbox.Add(db, new AuditEvent("loan.opened")
    {
        Actor = AuditActor.User("usr_mira"),
        Targets = { new AuditTarget("book", book) },
        Changes = { new AuditChange("copies", null, copies).AttributedTo(new ChangeRecord("loan", book) { Version = "1" }) },
        Context = { OperationId = audit.Carrier().OperationId },
    });
    try
    {
        await db.SaveChangesAsync();
    }
    catch (DbUpdateException)
    {
        return Results.Conflict();
    }

    outbox.Wake();
    return Results.NoContent();
});

await using (var scope = app.Services.CreateAsyncScope())
{
    var db = scope.ServiceProvider.GetRequiredService<LibraryContext>();
    await db.Database.ExecuteSqlRawAsync(db.Database.GenerateCreateScript());
    try
    {
        await RunAsync(db);
    }
    finally
    {
        await app.StopAsync();
        await db.Database.ExecuteSqlRawAsync(LibraryContext.DropSchema);
    }
}

async Task RunAsync(LibraryContext db)
{
    await app.StartAsync();
    using var http = new HttpClient { BaseAddress = new Uri(app.Urls.First()) };
    Expect((await http.PostAsync("/loans/atlas/2", null)).StatusCode == HttpStatusCode.NoContent, "the valid loan to be saved");
    Expect((await http.PostAsync("/loans/almanac/0", null)).StatusCode == HttpStatusCode.Conflict, "the database to refuse an empty loan");
    Expect(await db.Loans.CountAsync() == 1 && await db.Set<OutboxEntry>().CountAsync() == 1, "one loan with one event, and nothing of the refused one");

    var outbox = app.Services.GetRequiredService<AuditOutbox<LibraryContext>>();
    var deadline = DateTime.UtcNow.AddSeconds(30);
    CaptureHealth health;
    while ((health = await outbox.GetHealthAsync()).Pending.Count > 0 && DateTime.UtcNow < deadline)
    {
        await Task.Delay(100);
    }

    Expect(health is { Status: CaptureHealthStatus.Ok, Source: "library", Pending.Count: 0, Delivered.LastAt: not null }, "a healthy outbox: " + JsonSerializer.Serialize(health));
    var entry = await db.Set<OutboxEntry>().AsNoTracking().SingleAsync();
    Expect(entry.State == OutboxState.Delivered && logbird.Requests.Single() == $$"""{"events":[{{entry.Body}}]}""", "the stored bytes to be what was sent");
    using var body = JsonDocument.Parse(entry.Body);
    Expect(!string.IsNullOrEmpty(body.RootElement.GetProperty("context").GetProperty("operationId").GetString()), "the request's operation id on the event");
    Expect(body.RootElement.GetProperty("changes")[0].GetProperty("record").GetProperty("id").GetString() == "atlas", "the record the application named");
    Console.WriteLine($"Outbox consumer: stored, rolled back, delivered and healthy on {Environment.Version} with EF Core {typeof(DbContext).Assembly.GetName().Version}");
}

// The application really runs the packed Logbird packages, one version of each.
static void CheckPackages()
{
    using var dependencies = JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "OutboxConsumer.deps.json")));
    var libraries = dependencies.RootElement.GetProperty("libraries").EnumerateObject().Where(library => library.Name.StartsWith("Logbird", StringComparison.OrdinalIgnoreCase)).ToList();
    Expect(libraries.Count == 3 && libraries.TrueForAll(library => library.Value.GetProperty("type").GetString() == "package"), "three Logbird packages");
    Expect(libraries.Select(library => library.Name.Split('/')[1]).Distinct().Count() == 1, "one version of the Logbird packages");
    Console.WriteLine(string.Join(", ", libraries.Select(library => library.Name)));
}

static void Expect(bool condition, string what)
{
    if (!condition)
    {
        throw new InvalidOperationException("Expected " + what);
    }
}

internal sealed class Loan
{
    public int Id { get; init; }

    public required string Book { get; init; }

    public int Copies { get; init; }
}

internal sealed class LibraryContext(DbContextOptions<LibraryContext> options) : DbContext(options)
{
    private static readonly string Schema = "outbox_consumer_" + Guid.NewGuid().ToString("N")[..12];

    public static readonly string DropSchema = $"DROP SCHEMA {Schema} CASCADE";

    public DbSet<Loan> Loans => Set<Loan>();

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        modelBuilder.HasDefaultSchema(Schema);
        modelBuilder.Entity<Loan>().ToTable(table => table.HasCheckConstraint("loan_copies_check", "\"Copies\" > 0"));
        modelBuilder.AddLogbirdOutbox();
    }
}

/// <summary>An in-process stand-in for Logbird: it keeps the text of each request and acknowledges every event.</summary>
internal sealed class StandIn : HttpMessageHandler
{
    public ConcurrentQueue<string> Requests { get; } = new();

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        var text = await request.Content!.ReadAsStringAsync(cancellationToken);
        Requests.Enqueue(text);
        using var document = JsonDocument.Parse(text);
        var ids = document.RootElement.GetProperty("events").EnumerateArray().Select(item => item.GetProperty("id").GetString()).ToArray();
        var answer = JsonSerializer.Serialize(new { accepted = ids.Length, ids, rejected = Array.Empty<object>(), warnings = Array.Empty<object>() });
        return new HttpResponseMessage(HttpStatusCode.Accepted) { Content = new StringContent(answer, Encoding.UTF8, "application/json") };
    }
}
