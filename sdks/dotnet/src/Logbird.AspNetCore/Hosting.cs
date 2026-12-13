using System;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Hosting;

namespace Logbird.AspNetCore;

/// <summary>Owns the client: shutdown waits once, within the host's budget, and the container never waits again.</summary>
internal sealed class LogbirdClientOwner(LogbirdClient client) : IAsyncDisposable, IDisposable
{
    private int _hostStopping;

    public LogbirdClient Client { get; } = client;

    /// <summary>Sends what is queued, within <see cref="LogbirdOptions.ShutdownTimeout"/> and the host's own token.</summary>
    public async Task StopForHostAsync(CancellationToken cancellationToken)
    {
        Volatile.Write(ref _hostStopping, 1);
        try
        {
            await Client.DisposeAsync().AsTask().WaitAsync(cancellationToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            // The host's budget ran out first: stop sending and report everything not yet delivered on the thread pool, without
            // holding the host any longer.
            _ = Client.AbandonNow();
        }
    }

    public ValueTask DisposeAsync()
    {
        if (Volatile.Read(ref _hostStopping) == 1)
        {
            // The host already stopped Logbird within its budget; whatever is left is reported in the background.
            _ = Client.AbandonNow();
            return default;
        }

        // No host stopped it (a plain service provider): the client's own bounded shutdown.
        return Client.DisposeAsync();
    }

    public void Dispose()
    {
        if (Volatile.Read(ref _hostStopping) == 1)
        {
            _ = Client.AbandonNow();
            return;
        }

        Client.Dispose();
    }
}

/// <summary>The registered <see cref="ILogbirdClient"/>: the owner's client, without a way to dispose it.</summary>
internal sealed class HostedLogbirdClient(LogbirdClient client) : ILogbirdClient
{
    public LogbirdClient Core => client;

    public LogbirdStats Stats => client.Stats;

    public void Track(AuditEvent auditEvent) => client.Track(auditEvent);

    public Task<bool> FlushAsync(CancellationToken cancellationToken = default) => client.FlushAsync(cancellationToken);
}

/// <summary>Captures the request's audit context once per request.</summary>
internal sealed class LogbirdMiddleware(RequestDelegate next, LogbirdRequestOptions options, AuditSink sink, IHttpContextAccessor accessor)
{
    public Task InvokeAsync(HttpContext context)
    {
        try
        {
            // Get-or-create: a re-executed pipeline (an exception handler) keeps the request's first operation id.
            var feature = RequestContext.GetOrCapture(context, options, sink);
            if (options.AutoTrack is { } autoTrack && !feature.SummaryStarted
                && autoTrack.Methods.Contains(context.Request.Method, StringComparer.OrdinalIgnoreCase))
            {
                feature.SummaryStarted = true;
                var action = "http." + context.Request.Method.ToLowerInvariant();
                var summary = new RequestSummary(context, feature, new RequestAuditLog(sink, accessor, options), sink, action, autoTrack);
                if (summary.Start())
                {
                    return summary.RunAsync(next);
                }
            }
        }
        catch (Exception)
        {
            sink.Warn("capture_failed", "Logbird could not prepare an HTTP request summary.");
        }

        return next(context);
    }
}

/// <summary>Sends what is queued when the host stops, within the host's shutdown budget.</summary>
internal sealed class LogbirdShutdown(LogbirdClientOwner owner) : IHostedService
{
    public Task StartAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    public Task StopAsync(CancellationToken cancellationToken) => owner.StopForHostAsync(cancellationToken);
}
