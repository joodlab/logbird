using System;
using System.Diagnostics;
using System.Net.Http;
using System.Text.Json.Nodes;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Http;

namespace Logbird.AspNetCore;

/// <summary>One automatic audit event for a request that opts in.</summary>
internal sealed class RequestSummary(HttpContext http, AuditRequestFeature feature, RequestAuditLog audit, AuditSink sink,
    string action, RequestAuditOptions options)
{
    private readonly long _started = Stopwatch.GetTimestamp();
    private readonly DateTimeOffset _occurredAt = DateTimeOffset.UtcNow;
    private readonly Func<HttpContext, bool>? _skip = options.Skip;
    private readonly bool _asParent = options.AsParent;
    private readonly bool _includeMessage = options.IncludeErrorMessage;

    public bool Start()
    {
        if (!_asParent)
        {
            return true;
        }

        if (_skip?.Invoke(http) == true)
        {
            return false;
        }

        feature.SummaryEventId = LogbirdClient.NewEventId();
        return true;
    }

    public async Task RunAsync(RequestDelegate next)
    {
        Exception? error = null;
        try
        {
            await next(http).ConfigureAwait(false);
        }
        catch (Exception exception)
        {
            error = exception;
            throw;
        }
        finally
        {
            Finish(error);
        }
    }

    private void Finish(Exception? error)
    {
        try
        {
            if (!_asParent && _skip?.Invoke(http) == true)
            {
                return;
            }

            var response = http.Response;
            int? status = response.HasStarted ? response.StatusCode : null;
            var failed = error is not null || !status.HasValue || status >= 400 || http.RequestAborted.IsCancellationRequested;
            var metadata = new JsonObject { ["path"] = http.Request.Path.Value ?? string.Empty };
            if (status is int code)
            {
                metadata["status"] = code;
            }

            metadata["durationMs"] = (long)Math.Round(Stopwatch.GetElapsedTime(_started).TotalMilliseconds, MidpointRounding.AwayFromZero);
            metadata["events"] = feature.Recorded;
            if (error is not null)
            {
                metadata["error"] = ErrorSummary(error, _includeMessage);
            }

            audit.RecordSummary(action, e =>
            {
                e.Id = feature.SummaryEventId;
                e.OccurredAt = _occurredAt;
                e.Outcome = failed ? AuditOutcome.Failure : AuditOutcome.Success;
                e.Metadata = metadata;
                e.IsRequestSummary = true;
            }, http, feature);
        }
        catch (Exception)
        {
            sink.Warn("capture_failed", "Logbird could not capture an HTTP request summary.", action);
        }
    }

    private static JsonObject ErrorSummary(Exception error, bool includeMessage)
    {
        var message = Read(() => error.Message);
        var stack = Read(() => error.StackTrace);
        var name = error.GetType().Name;
        var summary = new JsonObject { ["name"] = IsIdentifier(name, message, stack) ? name : "Error" };

        try
        {
            var code = error.Data["code"] ?? error.Data["Code"];
            if (code is string text && IsIdentifier(text, message, stack))
            {
                summary["code"] = text;
            }
            else if (code is int numeric)
            {
                summary["code"] = numeric;
            }
        }
        catch (Exception)
        {
            // Application exception data is optional.
        }

        var status = error switch
        {
            BadHttpRequestException failure => failure.StatusCode,
            HttpRequestException failure => (int?)failure.StatusCode,
            _ => null,
        };
        if (status is >= 100 and <= 599)
        {
            summary["status"] = status.Value;
        }

        if (includeMessage && !string.IsNullOrEmpty(message))
        {
            // Avoid cutting a surrogate pair in half.
            var end = message.Length <= 256 ? message.Length : char.IsHighSurrogate(message[255]) ? 255 : 256;
            summary["message"] = message[..end];
        }

        return summary;
    }

    private static string? Read(Func<string?> read)
    {
        try
        {
            return read();
        }
        catch (Exception)
        {
            return null;
        }
    }

    private static bool IsIdentifier(string value, string? message, string? stack)
    {
        if (value.Length is < 1 or > 64 || value == message || value == stack
            || (value.Length > 16 && message?.Contains(value, StringComparison.Ordinal) == true))
        {
            return false;
        }

        foreach (var c in value)
        {
            if (c is not (>= 'A' and <= 'Z' or >= 'a' and <= 'z' or >= '0' and <= '9' or '_' or '.' or ':' or '-'))
            {
                return false;
            }
        }

        return true;
    }
}
