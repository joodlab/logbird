using System;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Logbird.EntityFrameworkCore;

internal sealed partial class OutboxWorker<TContext>(AuditOutbox<TContext> outbox, ILogger<OutboxWorker<TContext>> logger) : BackgroundService
    where TContext : DbContext
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        // A failure that lasts is logged once, not at every attempt. GetHealthAsync reports it for as long as it lasts.
        string? deliveryFailure = null;
        string? databaseFailure = null;
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                var summary = await outbox.DrainAsync(stoppingToken).ConfigureAwait(false);
                databaseFailure = null;
                if (summary.Rejected > 0)
                {
                    LogRejected(logger, summary.Rejected);
                }

                if (summary.Failure is { } failure && failure.Code != deliveryFailure)
                {
                    LogFailure(logger, failure.Code, failure.StatusCode is { } status ? $"HTTP {(int)status}" : "no answer");
                }

                // A drain that found nothing due has learned nothing about the last failure.
                deliveryFailure = summary.Requests > 0 ? summary.Failure?.Code : deliveryFailure;
            }
            catch (OutboxException e) when (e.Code == OutboxErrorCode.DeliveryNotConfigured)
            {
                throw;
            }
            catch (Exception e)
            {
                // The database is unreachable, or the table does not exist yet. Nothing is lost: the rows wait.
                if (e.GetType().Name != databaseFailure)
                {
                    databaseFailure = e.GetType().Name;
                    LogError(logger, e);
                }
            }

            try
            {
                await outbox.WaitForWorkAsync(stoppingToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                return;
            }
        }
    }

    [LoggerMessage(EventId = 1, Level = LogLevel.Error, Message = "Logbird rejected {Count} audit event(s). They stay in the outbox until someone corrects, requeues or dismisses them.")]
    private static partial void LogRejected(ILogger logger, int count);

    [LoggerMessage(EventId = 2, Level = LogLevel.Warning, Message = "Audit events are waiting in the outbox: {Code} ({Answer}). Retrying.")]
    private static partial void LogFailure(ILogger logger, string code, string answer);

    [LoggerMessage(EventId = 3, Level = LogLevel.Error, Message = "The audit outbox could not be drained. Retrying.")]
    private static partial void LogError(ILogger logger, Exception exception);
}
