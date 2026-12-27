using System;
using System.Threading;
using System.Threading.Tasks;

namespace Logbird.Tests;

/// <summary>Runs an operation that must not block on its own task, so a hang fails the test instead of stalling it.</summary>
internal static class Deadline
{
    public static async Task Within(TimeSpan limit, Func<Task> operation)
    {
        var task = Task.Run(operation);
        if (!await Met(task, limit).ConfigureAwait(false))
        {
            throw new TimeoutException("The operation did not finish within " + limit + ".");
        }

        await task.ConfigureAwait(false);
    }

    /// <summary>
    /// Whether the task finished within the limit, whatever its outcome, which the caller then observes. The watchdog
    /// timer is cancelled when the wait ends, so a test that finishes early leaves no timer running.
    /// </summary>
    public static async Task<bool> Met(Task task, TimeSpan limit)
    {
        using var release = new CancellationTokenSource();
        try
        {
            return await Task.WhenAny(task, Task.Delay(limit, release.Token)).ConfigureAwait(false) == task;
        }
        finally
        {
            release.Cancel();
        }
    }

    public static Task Within(TimeSpan limit, Action operation) => Within(limit, () =>
    {
        operation();
        return Task.CompletedTask;
    });
}
