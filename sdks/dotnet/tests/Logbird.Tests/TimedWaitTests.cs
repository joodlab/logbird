using System;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;
using Logbird.Internal;

namespace Logbird.Tests;

/// <summary>A bounded wait ends its timer with the wait, so a quick shutdown leaves nothing running until the limit.</summary>
public class TimedWaitTests
{
    [Fact]
    public async Task A_task_that_finishes_first_cancels_the_timer()
    {
        var work = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var token = CancellationToken.None;
        Task? timer = null;
        var waiting = TimedWait.WithinAsync(work.Task, TimeSpan.FromHours(1), (limit, cancel) =>
        {
            token = cancel;
            return timer = Task.Delay(limit, cancel);
        });
        Assert.False(waiting.IsCompleted);
        Assert.False(token.IsCancellationRequested);

        work.SetResult(true);

        Assert.True(await Deadline.Met(waiting, TimeSpan.FromSeconds(30)), "the wait did not end with the task");
        Assert.True(await waiting);
        Assert.True(token.IsCancellationRequested);
        Assert.True(timer!.IsCanceled);
    }

    [Fact]
    public async Task The_limit_ends_the_wait_and_leaves_the_task_alone()
    {
        var work = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);

        Assert.False(await TimedWait.WithinAsync(work.Task, TimeSpan.FromMilliseconds(50)));
        Assert.False(work.Task.IsCompleted);
        Assert.False(await TimedWait.WithinAsync(work.Task, TimeSpan.Zero));
    }

    [Fact]
    public async Task A_finished_task_starts_no_timer()
    {
        var timers = 0;
        Task Count(TimeSpan limit, CancellationToken cancel)
        {
            timers++;
            return Task.Delay(limit, cancel);
        }

        Assert.True(await TimedWait.WithinAsync(Task.CompletedTask, TimeSpan.Zero, Count));
        Assert.True(await TimedWait.WithinAsync(Task.FromException(new InvalidOperationException("fictional failure")), TimeSpan.FromHours(1), Count));
        Assert.Equal(0, timers);
    }

    [Fact]
    public async Task A_task_that_fails_or_is_cancelled_while_waited_for_counts_as_finished_and_is_not_thrown()
    {
        var failing = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var cancelling = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var failed = TimedWait.WithinAsync(failing.Task, TimeSpan.FromHours(1));
        var cancelled = TimedWait.WithinAsync(cancelling.Task, TimeSpan.FromHours(1));

        failing.SetException(new InvalidOperationException("fictional failure"));
        cancelling.SetCanceled();

        Assert.True(await Deadline.Met(Task.WhenAll(failed, cancelled), TimeSpan.FromSeconds(30)), "the waits did not end with their tasks");
        Assert.True(await failed);
        Assert.True(await cancelled);
        await Assert.ThrowsAsync<InvalidOperationException>(() => failing.Task);
    }

#if NET
    [Fact]
    public async Task Disposed_clients_leave_no_shutdown_timers_running()
    {
        // Each client used to leave two timers behind on a quick shutdown: one for the full ShutdownTimeout and one of
        // 5 seconds for pending callbacks. The count is process wide and other tests run timers too, so the bound
        // leaves room for them: the 400 clients here would have left at least 800.
        const int clients = 400;
        using var http = new HttpClient(new FakeServer());
        var before = Timer.ActiveCount;

        for (var i = 0; i < clients; i++)
        {
            var client = new LogbirdClient(
                new LogbirdOptions
                {
                    Endpoint = new Uri("https://audit.example.invalid/"),
                    IngestKey = "lb_ingest_fictional",
                    FlushInterval = TimeSpan.FromHours(1),
                    ShutdownTimeout = TimeSpan.FromHours(1),
                },
                http);
            await Deadline.Within(TimeSpan.FromSeconds(30), () => client.DisposeAsync().AsTask());
        }

        var left = Timer.ActiveCount - before;
        Assert.True(left < clients / 2, left + " timers were still running after " + clients + " clients shut down");
    }
#endif
}
