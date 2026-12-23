using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Logbird.Internal;

namespace Logbird.Delivery;

/// <summary>
/// Makes one delivery attempt with prepared events and says what Logbird answered for each of them. It never queues or
/// retries: the caller stores the events and decides when to try again. Thread-safe; create one and dispose it on shutdown.
/// </summary>
public sealed class EventSender : IDisposable
{
    /// <summary>The most events one request may carry.</summary>
    public const int MaxEvents = 1000;

    /// <summary>The most bytes one request may have: each event's UTF-8 JSON plus one byte, and 13 for the envelope.</summary>
    public const int MaxRequestBytes = 5 * 1024 * 1024;

    private readonly HttpClient _http;
    private readonly bool _ownsHttp;
    private readonly Uri _eventsUri;
    private readonly AuthenticationHeaderValue _authorization;
    private readonly TimeSpan _requestTimeout;

    /// <summary>Creates a sender.</summary>
    /// <param name="endpoint">Your Logbird origin, as in <see cref="LogbirdOptions.Endpoint"/>.</param>
    /// <param name="ingestKey">A project ingest key.</param>
    /// <param name="requestTimeout">Bounds one attempt, response included. Defaults to 30 seconds, at most 5 minutes.</param>
    /// <param name="allowInsecureHttp">See <see cref="LogbirdOptions.AllowInsecureHttp"/>.</param>
    /// <param name="httpClient">
    /// A client to send with, which the sender does not dispose. It must not follow redirects. When omitted, the sender owns
    /// one that follows no redirects and uses no proxy.
    /// </param>
    /// <exception cref="ArgumentException">An argument is invalid.</exception>
    public EventSender(Uri endpoint, string ingestKey, TimeSpan? requestTimeout = null, bool allowInsecureHttp = false, HttpClient? httpClient = null)
    {
        Endpoints.Validate(endpoint, allowInsecureHttp, nameof(endpoint));
        _authorization = new AuthenticationHeaderValue("Bearer", Guard.NotBlank(ingestKey, nameof(ingestKey)));
        _requestTimeout = requestTimeout ?? TimeSpan.FromSeconds(30);
        if (_requestTimeout < TimeSpan.FromMilliseconds(1) || _requestTimeout > TimeSpan.FromMinutes(5))
        {
            throw new ArgumentOutOfRangeException(nameof(requestTimeout), "The request timeout must be between 1 ms and 5 minutes.");
        }

        _eventsUri = BatchSender.EventsUri(endpoint);
        _http = httpClient ?? new HttpClient(LogbirdClient.CreateHandler()) { Timeout = Timeout.InfiniteTimeSpan };
        _ownsHttp = httpClient is null;
    }

    /// <summary>Sends the events in one request, once. A delivery failure is part of the result, never an exception.</summary>
    /// <param name="events">1 to <see cref="MaxEvents"/> events that fit <see cref="MaxRequestBytes"/>.</param>
    /// <param name="cancellationToken">Abandons the attempt. The events may be stored already.</param>
    /// <exception cref="OperationCanceledException"><paramref name="cancellationToken"/> was cancelled.</exception>
    public async Task<DeliveryAttempt> SendAsync(IReadOnlyList<PreparedEvent> events, CancellationToken cancellationToken = default)
    {
        Guard.NotNull(events, nameof(events));
        if (events.Count is 0 or > MaxEvents)
        {
            throw new ArgumentException($"One request carries 1 to {MaxEvents} events.", nameof(events));
        }

        var body = Encoding.UTF8.GetBytes("{\"events\":[" + string.Join(",", events.Select(item => item.Json)) + "]}");
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        limit.CancelAfter(_requestTimeout);
        HttpResponseMessage? response = null;
        try
        {
            using var request = BatchSender.CreateRequest(_eventsUri, _authorization, body);
            response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, limit.Token).ConfigureAwait(false);
            return await ReadAsync(response, events, limit.Token).ConfigureAwait(false);
        }
        catch (Exception) when (!cancellationToken.IsCancellationRequested)
        {
            // Whatever the transport threw, no answer was read: the events may be stored, and sending them again is safe.
            return Failed(events, limit.IsCancellationRequested ? DeliveryFailure.Timeout : DeliveryFailure.RequestFailed, response);
        }
        catch (Exception) when (limit.IsCancellationRequested)
        {
            throw new OperationCanceledException(cancellationToken);
        }
        finally
        {
            if (response is not null)
            {
                BatchSender.DisposeQuietly(response);
            }
        }
    }

    private static async Task<DeliveryAttempt> ReadAsync(HttpResponseMessage response, IReadOnlyList<PreparedEvent> events, CancellationToken cancellationToken)
    {
        var status = (int)response.StatusCode;
        if (status is >= 300 and < 400)
        {
            return Failed(events, DeliveryFailure.Redirect, response);
        }

        var partial = response.StatusCode == HttpStatusCode.ServiceUnavailable;
        if (!response.IsSuccessStatusCode && !partial)
        {
            return Failed(events, DeliveryFailure.HttpError, response);
        }

        var bytes = await BatchSender.ReadBodyAsync(response, BatchSender.MaxResponseBytes, cancellationToken).ConfigureAwait(false);
        if (!BatchSender.TryParse(bytes, out var document))
        {
            return Failed(events, partial ? DeliveryFailure.HttpError : DeliveryFailure.Unacknowledged, response);
        }

        using (document)
        {
            var ids = events.Select(item => item.Id).ToArray();
            if (!partial)
            {
                return new DeliveryAttempt(Acknowledgement.Read(document.RootElement, ids, partial: false), DeliveryFailure.Unacknowledged, response);
            }

            return BatchSender.PendingError(document.RootElement) is { } error
                ? new DeliveryAttempt(error.TryGetProperty("details", out var details) ? Acknowledgement.Read(details, ids, partial: true) : Unsettled(events), BatchSender.Text(error.GetProperty("code")), response)
                : Failed(events, DeliveryFailure.HttpError, response);
        }
    }

    private static DeliveryAttempt Failed(IReadOnlyList<PreparedEvent> events, string code, HttpResponseMessage? response)
        => new(Unsettled(events), code, response);

    private static DeliveryOutcome[] Unsettled(IReadOnlyList<PreparedEvent> events)
        => Enumerable.Repeat(DeliveryOutcome.Unsettled, events.Count).ToArray();

    /// <inheritdoc />
    public void Dispose()
    {
        if (_ownsHttp)
        {
            _http.Dispose();
        }
    }
}

/// <summary>The result of one <see cref="EventSender.SendAsync"/>.</summary>
public sealed class DeliveryAttempt
{
    internal DeliveryAttempt(DeliveryOutcome[] outcomes, string failureCode, HttpResponseMessage? response)
    {
        Outcomes = ReadOnly.List(outcomes);
        if (outcomes.Any(outcome => outcome.State == DeliveryState.Unsettled))
        {
            Failure = new DeliveryFailure(failureCode, response?.StatusCode);
        }

        if (BatchSender.RetryAfter(response) is { } milliseconds and >= 0)
        {
            RetryAfter = TimeSpan.FromMilliseconds(Math.Min(milliseconds, TimeSpan.FromDays(1).TotalMilliseconds));
        }
    }

    /// <summary>One outcome per event, by position.</summary>
    public IReadOnlyList<DeliveryOutcome> Outcomes { get; }

    /// <summary>Why at least one event is unsettled, or null when every event is settled.</summary>
    public DeliveryFailure? Failure { get; }

    /// <summary>How long the server asked to wait, when it did. At most one day.</summary>
    public TimeSpan? RetryAfter { get; }
}

/// <summary>What one attempt established for one event.</summary>
public enum DeliveryState
{
    /// <summary>Unknown. The event may already be stored, and is safe to send again with the same bytes.</summary>
    Unsettled = 0,

    /// <summary>Logbird confirmed that it stored the event.</summary>
    Delivered = 1,

    /// <summary>Logbird refused the event. Sending the same bytes again gives the same answer until the cause is fixed.</summary>
    Rejected = 2,
}

/// <summary>What one attempt established for one event, and the codes the server gave.</summary>
public sealed class DeliveryOutcome
{
    /// <summary>The warning recorded for an adjustment without a code of its own, such as a corrected time.</summary>
    internal const string Adjusted = "adjusted";

    internal static readonly DeliveryOutcome Unsettled = new(DeliveryState.Unsettled, null, []);

    private DeliveryOutcome(DeliveryState state, string? rejectionCode, IReadOnlyList<string> warnings)
    {
        State = state;
        RejectionCode = rejectionCode;
        Warnings = ReadOnly.List(warnings);
    }

    internal static DeliveryOutcome Delivered(IReadOnlyList<string> warnings) => new(DeliveryState.Delivered, null, warnings);

    internal static DeliveryOutcome Rejected(string? code) => new(DeliveryState.Rejected, code, []);

    /// <summary>The outcome.</summary>
    public DeliveryState State { get; }

    /// <summary>Why the event was rejected, for example <c>invalid_event</c>. Null for a code this SDK does not know.</summary>
    public string? RejectionCode { get; }

    /// <summary>Warning codes about a delivered event, for example <c>targets_truncated</c>. <c>adjusted</c> stands for a warning without a code.</summary>
    public IReadOnlyList<string> Warnings { get; }
}

/// <summary>Why an attempt left events unsettled.</summary>
public sealed class DeliveryFailure
{
    /// <summary>The server or a proxy answered an error.</summary>
    public const string HttpError = "ingest_http_error";

    /// <summary>The answer was a redirect, which is never followed. The endpoint is probably wrong.</summary>
    public const string Redirect = "ingest_redirect";

    /// <summary>No complete answer came in time.</summary>
    public const string Timeout = "ingest_timeout";

    /// <summary>The request failed before a complete answer was read.</summary>
    public const string RequestFailed = "ingest_request_failed";

    /// <summary>The answer was a success that did not name every event.</summary>
    public const string Unacknowledged = "ingest_unacknowledged";

    /// <summary>Logbird is still settling an earlier write of these events.</summary>
    public const string Pending = "ingest_pending";

    /// <summary>Logbird could not reach its storage.</summary>
    public const string Unavailable = "ingest_unavailable";

    internal DeliveryFailure(string code, HttpStatusCode? statusCode)
    {
        Code = code;
        StatusCode = statusCode;
    }

    /// <summary>One of the constants of this class.</summary>
    public string Code { get; }

    /// <summary>The HTTP status, when the server answered.</summary>
    public HttpStatusCode? StatusCode { get; }
}
