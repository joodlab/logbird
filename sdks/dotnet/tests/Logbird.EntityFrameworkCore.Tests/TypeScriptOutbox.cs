using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;
using Logbird.Tests;
using Npgsql;

namespace Logbird.EntityFrameworkCore.Tests;

/// <summary>The real <c>@logbird/outbox</c> in a Node process, on the table of a test. See cross-sdk/outbox-worker.ts.</summary>
internal sealed class TypeScriptOutbox : IDisposable
{
    public const string Variable = "LOGBIRD_IT_TS_OUTBOX";

    /// <summary>The root of a checkout with packages/integrations/outbox and its dependencies installed.</summary>
    public static readonly string? Checkout = Environment.GetEnvironmentVariable(Variable) is { Length: > 0 } value ? value : null;

    public static readonly string? SkipReason = Checkout is null && !WarehouseDatabase.IsRequired("typescript")
        ? $"Set {Variable} to a checkout with packages/integrations/outbox, after pnpm install, and {WarehouseDatabase.Variable}."
        : null;

    private readonly Process _process;

    public TypeScriptOutbox(string schema, Uri endpoint)
    {
        if (Checkout is null || WarehouseDatabase.ConnectionString is null)
        {
            throw new InvalidOperationException($"These tests need both {Variable} and {WarehouseDatabase.Variable}.");
        }

        var repository = new DirectoryInfo(AppContext.BaseDirectory);
        while (repository is not null && !File.Exists(Path.Combine(repository.FullName, "pnpm-workspace.yaml")))
        {
            repository = repository.Parent;
        }

        var connection = new NpgsqlConnectionStringBuilder(WarehouseDatabase.ConnectionString);
        _process = Process.Start(new ProcessStartInfo("node", ["--import", "tsx", "sdks/dotnet/tests/cross-sdk/outbox-worker.ts"])
        {
            WorkingDirectory = repository!.FullName,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            StandardInputEncoding = new System.Text.UTF8Encoding(false),
            StandardOutputEncoding = System.Text.Encoding.UTF8,
            Environment =
            {
                ["LOGBIRD_OUTBOX_WORKER"] = JsonSerializer.Serialize(new
                {
                    root = Checkout,
                    table = schema + ".logbird_outbox",
                    endpoint,
                    host = connection.Host,
                    port = connection.Port,
                    user = connection.Username,
                    password = connection.Password,
                    database = connection.Database,
                }),
            },
        })!;
    }

    /// <summary>Runs one command. A process answers its commands in order.</summary>
    public Task<JsonNode?> CallAsync(string call, params object[] args) => CallJsonAsync(call, JsonSerializer.Serialize(args));

    /// <summary>As <see cref="CallAsync"/>, with arguments that .NET's own JSON writer would refuse or spell differently.</summary>
    public async Task<JsonNode?> CallJsonAsync(string call, string args)
    {
        await _process.StandardInput.WriteLineAsync($$"""{"call":"{{call}}","args":{{args}}}""");
        await _process.StandardInput.FlushAsync();
        var line = await _process.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(60))
            ?? throw new InvalidOperationException($"The TypeScript outbox stopped. Is {Variable} a checkout with packages/integrations/outbox, after pnpm install?");
        var answer = JsonNode.Parse(line)!;
        return answer["error"] is { } error ? throw new InvalidOperationException($"{call}: {error}") : answer["value"];
    }

    public void Kill()
    {
        _process.Kill();
        _process.WaitForExit();
    }

    public void Dispose()
    {
        if (!_process.HasExited)
        {
            Kill();
        }

        _process.Dispose();
    }
}

/// <summary>Puts a <see cref="FakeServer"/> on a real port, so another process can send to it.</summary>
internal sealed class HttpFront : IDisposable
{
    private readonly HttpListener _listener = new();
    private readonly HttpMessageInvoker _server;

    public HttpFront(FakeServer server)
    {
        _server = new HttpMessageInvoker(server, disposeHandler: false);
        Endpoint = SilentServer.Listen(_listener);
        _ = ServeAsync();
    }

    public Uri Endpoint { get; }

    private async Task ServeAsync()
    {
        while (_listener.IsListening)
        {
            HttpListenerContext context;
            try
            {
                context = await _listener.GetContextAsync();
            }
            catch (Exception) when (!_listener.IsListening)
            {
                return;
            }

            _ = AnswerAsync(context);
        }
    }

    private async Task AnswerAsync(HttpListenerContext context)
    {
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, context.Request.Url) { Content = new StreamContent(context.Request.InputStream) };
            foreach (var name in context.Request.Headers.AllKeys.OfType<string>())
            {
                request.Headers.TryAddWithoutValidation(name, context.Request.Headers[name]);
            }

            using var answer = await _server.SendAsync(request, CancellationToken.None);
            context.Response.StatusCode = (int)answer.StatusCode;
            context.Response.ContentType = "application/json";
            if (answer.Headers.TryGetValues("Retry-After", out var wait))
            {
                context.Response.Headers["Retry-After"] = wait.Single();
            }

            context.Response.Close(await answer.Content.ReadAsByteArrayAsync(), willBlock: false);
        }
        catch (Exception error) when (error is HttpListenerException or ObjectDisposedException)
        {
            // The sender was killed, as the test meant.
        }
    }

    public void Dispose()
    {
        _listener.Abort();
        _server.Dispose();
    }
}
