// Two fictional bookshops move stock. The change and its audit event commit together; a hosted worker delivers the event.
using System.Text.Json;
using Logbird;
using Logbird.EntityFrameworkCore;
using Logbird.Example.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

var builder = Host.CreateApplicationBuilder(args);
builder.Logging.SetMinimumLevel(LogLevel.Warning);
builder.Logging.AddFilter("Microsoft.EntityFrameworkCore", LogLevel.None); // The transfer that rolls back is expected.
var settings = builder.Configuration;
var connectionString = settings.GetConnectionString("Shop") ?? throw new InvalidOperationException("Set ConnectionStrings__Shop (see README.md).");
var endpoint = new Uri(settings["Logbird:Endpoint"] ?? "http://127.0.0.1:4601");

builder.Services.AddDbContext<BookshopContext>(options => BookshopContext.Configure(options, connectionString));
builder.Services.AddScoped<StockTransfer>();
builder.Services.AddLogbirdOutbox<BookshopContext>(options =>
{
    options.Endpoint = endpoint;
    options.IngestKey = settings["Logbird:IngestKey"];
    options.Name = "bookshop-stock";
    options.Source = "bookshop";
});
builder.Services.AddLogbirdOutboxWorker<BookshopContext>();
using var host = builder.Build();

var outbox = host.Services.GetRequiredService<AuditOutbox<BookshopContext>>();
var (harbor, hill) = await PrepareAsync();
Console.WriteLine($"Moved 3 copies: event {await MoveAsync(3)}");
try
{
    await MoveAsync(50);
}
catch (DbUpdateException)
{
    Console.WriteLine("Moving 50 copies rolled back: the shop does not have them");
}

await ReportAsync("Before the worker starts");
await host.StartAsync();
var deadline = DateTime.UtcNow.AddSeconds(20);
while ((await outbox.GetHealthAsync()).Pending.Count > 0 && DateTime.UtcNow < deadline)
{
    await Task.Delay(200);
}

await host.StopAsync();
var health = await ReportAsync("After the worker ran");
if (health.Pending.Count > 0)
{
    Console.WriteLine(JsonSerializer.Serialize(health));
    return 1;
}

if (settings["Logbird:ReadKey"] is { } readKey)
{
    using var reader = new LogbirdReadClient(new LogbirdReadOptions { Endpoint = endpoint, ReadKey = readKey });
    for (long? after = 0; after is not null;)
    {
        var report = await outbox.ReconcileAsync(reader, after.Value);
        Console.WriteLine($"Compared with Logbird: {report.Checked} checked, {report.Matched} matched, {report.Missing.Count} missing, {report.Different.Count} different");
        after = report.Next;
    }
}

return 0;

async Task<(string Harbor, string Hill)> PrepareAsync()
{
    await using var scope = host.Services.CreateAsyncScope();
    var db = scope.ServiceProvider.GetRequiredService<BookshopContext>();
    await db.Database.MigrateAsync();
    var run = Guid.NewGuid().ToString("N")[..8];
    var stock = new[]
    {
        new StockItem { Id = run + "-harbor", Shop = "Harbor Books", Quantity = 10, Version = 1 },
        new StockItem { Id = run + "-hill", Shop = "Hill Street Books", Quantity = 2, Version = 1 },
    };
    db.AddRange(stock);
    await db.SaveChangesAsync();
    return (stock[0].Id, stock[1].Id);
}

// A new scope, so a new context, for each operation: a context whose save failed still holds the failed changes.
async Task<string> MoveAsync(int copies)
{
    await using var scope = host.Services.CreateAsyncScope();
    return await scope.ServiceProvider.GetRequiredService<StockTransfer>().MoveAsync(harbor, hill, copies);
}

async Task<CaptureHealth> ReportAsync(string moment)
{
    var report = await outbox.GetHealthAsync();
    Console.WriteLine($"{moment}: {JsonNamingPolicy.SnakeCaseLower.ConvertName(report.Status.ToString())}, {report.Pending.Count} pending ({report.Pending.NeverAttempted} never sent), {report.Rejected.Unresolved} rejected");
    return report;
}
