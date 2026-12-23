using System;
using Logbird.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;

namespace Microsoft.Extensions.DependencyInjection;

/// <summary>Registers the Logbird outbox.</summary>
public static class OutboxServiceCollectionExtensions
{
    /// <summary>
    /// Registers a singleton <see cref="AuditOutbox{TContext}"/> that takes its contexts from the container, so
    /// <c>AddDbContext</c> or <c>AddDbContextFactory</c> must register <typeparamref name="TContext"/>.
    /// </summary>
    /// <typeparam name="TContext">The application's context.</typeparam>
    /// <param name="services">The services.</param>
    /// <param name="configure">Sets the options.</param>
    public static IServiceCollection AddLogbirdOutbox<TContext>(this IServiceCollection services, Action<OutboxOptions> configure)
        where TContext : DbContext
    {
        ArgumentNullException.ThrowIfNull(services);
        ArgumentNullException.ThrowIfNull(configure);
        services.TryAddSingleton(provider =>
        {
            var options = new OutboxOptions();
            configure(options);
            var scopes = provider.GetRequiredService<IServiceScopeFactory>();
            return new AuditOutbox<TContext>(
                () =>
                {
                    var scope = scopes.CreateAsyncScope();
                    return new AuditOutbox<TContext>.Session(scope.ServiceProvider.GetRequiredService<TContext>(), scope);
                },
                options,
                provider.GetService<ILogger<AuditOutbox<TContext>>>());
        });
        return services;
    }

    /// <summary>
    /// Adds a hosted worker that delivers the events of <see cref="AddLogbirdOutbox{TContext}"/>. It can run in every
    /// instance of the application, or in a separate process. On shutdown it finishes the request in progress; keep
    /// <c>HostOptions.ShutdownTimeout</c> above <see cref="OutboxOptions.RequestTimeout"/>. Events of a request that was
    /// cut off are sent again, unchanged, once their lease expires.
    /// </summary>
    /// <typeparam name="TContext">The application's context.</typeparam>
    /// <param name="services">The services.</param>
    public static IServiceCollection AddLogbirdOutboxWorker<TContext>(this IServiceCollection services)
        where TContext : DbContext
    {
        ArgumentNullException.ThrowIfNull(services);
        return services.AddHostedService<OutboxWorker<TContext>>();
    }
}
