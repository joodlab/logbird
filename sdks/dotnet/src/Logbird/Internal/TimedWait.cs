using System;
using System.Threading;
using System.Threading.Tasks;

namespace Logbird.Internal;

/// <summary>
/// Waits for a task for a limited time without leaving the timer behind. A plain <c>Task.Delay</c> raced against the
/// task keeps its timer until the full limit has passed, which after a quick shutdown can be as long as
/// <see cref="LogbirdOptions.ShutdownTimeout"/>.
/// </summary>
internal static class TimedWait
{
    private static readonly Func<TimeSpan, CancellationToken, Task> SystemDelay = Task.Delay;

    /// <summary>
    /// Returns true when <paramref name="task"/> finished within <paramref name="limit"/>, whatever its outcome, and false
    /// when the limit passed first. Never throws for the task's own failure or cancellation; the caller observes those.
    /// The timer is released as soon as the wait ends.
    /// </summary>
    public static Task<bool> WithinAsync(Task task, TimeSpan limit) => WithinAsync(task, limit, SystemDelay);

    /// <summary>The same wait with the timer supplied, so a test can see that it is cancelled.</summary>
    internal static async Task<bool> WithinAsync(Task task, TimeSpan limit, Func<TimeSpan, CancellationToken, Task> delay)
    {
        // A finished task needs no timer at all.
        if (task.IsCompleted)
        {
            return true;
        }

        using var release = new CancellationTokenSource();
        try
        {
            var timer = delay(limit, release.Token);
            return await Task.WhenAny(task, timer).ConfigureAwait(false) == task;
        }
        finally
        {
            // Cancelling completes the delay and removes its timer. Only the delay is registered on this source, so no
            // other code runs here, and a cancelled task that nobody awaits raises no unobserved exception.
            release.Cancel();
        }
    }
}
