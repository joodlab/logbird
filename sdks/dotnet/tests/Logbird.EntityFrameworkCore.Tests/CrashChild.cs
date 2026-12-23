using System;
using System.Diagnostics;
using System.Net;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.EntityFrameworkCore;

namespace Logbird.EntityFrameworkCore.Tests;

/// <summary>What the crash tests run in a process of its own, so they can kill it.</summary>
internal static class CrashChild
{
    public static async Task Main(string[] args)
    {
        if (args is not [var mode, var schema, var endpoint])
        {
            return;
        }

        var options = new OutboxOptions { Endpoint = new Uri(endpoint), IngestKey = "lb_ingest_fictional", RequestTimeout = TimeSpan.FromSeconds(20) };
        using var outbox = new AuditOutbox<WarehouseContext>(() => WarehouseDatabase.Open(new WarehouseSchema(schema)), options);
        if (mode == "drain")
        {
            await outbox.DrainAsync();
            return;
        }

        await using var db = WarehouseDatabase.Open(new WarehouseSchema(schema));
        await using var transaction = await db.Database.BeginTransactionAsync();
        db.Add(new StockItem { Id = "uncommitted" });
        outbox.Add(db, new AuditEvent("stock.received") { Id = "uncommitted" });
        await db.SaveChangesAsync();
        Console.WriteLine("saved");
        await Task.Delay(Timeout.Infinite);
    }

    public static Process Start(string mode, string schema, string endpoint)
        => Process.Start(new ProcessStartInfo("dotnet", ["exec", "--roll-forward", "Major", typeof(CrashChild).Assembly.Location, mode, schema, endpoint]) { RedirectStandardOutput = true })!;
}

/// <summary>A real HTTP endpoint that takes requests and never answers them.</summary>
internal sealed class SilentServer : IDisposable
{
    private readonly HttpListener _listener = new();
    private readonly Uri _endpoint;

    public SilentServer() => _endpoint = Listen(_listener);

    public string Endpoint => _endpoint.AbsoluteUri;

    /// <summary>Starts a listener on a free port of this machine.</summary>
    public static Uri Listen(HttpListener listener)
    {
        string endpoint;
        using (var free = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0))
        {
            free.Start();
            endpoint = $"http://127.0.0.1:{((IPEndPoint)free.LocalEndpoint).Port}/";
        }

        listener.Prefixes.Add(endpoint);
        listener.Start();
        return new Uri(endpoint);
    }

    public async Task<string> ReceiveAsync()
    {
        var context = await _listener.GetContextAsync().WaitAsync(TimeSpan.FromSeconds(30));
        using var reader = new System.IO.StreamReader(context.Request.InputStream, Encoding.UTF8);
        return await reader.ReadToEndAsync();
    }

    public void Dispose() => _listener.Abort();
}
