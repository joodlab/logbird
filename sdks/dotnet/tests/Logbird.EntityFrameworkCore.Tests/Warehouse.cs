using System;
using System.Linq;
using System.Threading.Tasks;
using Microsoft.EntityFrameworkCore;

namespace Logbird.EntityFrameworkCore.Tests;

/// <summary>Stock of one fictional title in one fictional warehouse.</summary>
internal sealed class StockItem
{
    public required string Id { get; init; }

    public int Quantity { get; set; }

    public int Version { get; set; }
}

internal sealed class WarehouseContext(DbContextOptions<WarehouseContext> options, WarehouseSchema schema) : DbContext(options)
{
    public string SchemaName => schema.Name;

    public DbSet<StockItem> Stock => Set<StockItem>();

    public DbSet<OutboxEntry> Outbox => Set<OutboxEntry>();

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        modelBuilder.HasDefaultSchema(schema.Name);
        modelBuilder.Entity<StockItem>().ToTable("stock", table => table.HasCheckConstraint("stock_not_negative", "\"Quantity\" >= 0"));
        modelBuilder.AddLogbirdOutbox();
    }
}

/// <summary>A schema of its own for each test class, in the database named by <c>LOGBIRD_IT_POSTGRES</c>.</summary>
internal sealed record WarehouseSchema(string Name);

/// <summary>
/// A fact that needs a PostgreSQL database it may create a schema in. It is skipped without one, unless
/// <c>LOGBIRD_IT_REQUIRED</c> contains <c>postgres</c>: CI sets it, so a lost variable fails there.
/// </summary>
public sealed class PostgresFactAttribute : FactAttribute
{
    public PostgresFactAttribute()
    {
        if (WarehouseDatabase.ConnectionString is null && !WarehouseDatabase.IsRequired("postgres"))
        {
            Skip = "Set LOGBIRD_IT_POSTGRES to an Npgsql connection string of a disposable database to run against PostgreSQL.";
        }
    }
}

/// <summary>Creates the schema from the EF Core model, and drops exactly that schema afterwards.</summary>
public sealed class WarehouseDatabase : IAsyncLifetime
{
    public const string Variable = "LOGBIRD_IT_POSTGRES";

    public static readonly string? ConnectionString = Environment.GetEnvironmentVariable(Variable) is { Length: > 0 } value ? value : null;

    public static bool IsRequired(string service)
        => Environment.GetEnvironmentVariable("LOGBIRD_IT_REQUIRED")?.Split(',').Contains(service) == true;

    internal WarehouseSchema Schema { get; } = new("outbox_test_" + Guid.NewGuid().ToString("N")[..12]);

    internal WarehouseContext Open(bool retry = false) => Open(Schema, retry);

    internal static WarehouseContext Open(WarehouseSchema schema, bool retry = false)
        => new(new DbContextOptionsBuilder<WarehouseContext>()
            .UseNpgsql(ConnectionString ?? "Host=localhost", npgsql => _ = retry ? npgsql.EnableRetryOnFailure(2) : npgsql)
            .ReplaceService<Microsoft.EntityFrameworkCore.Infrastructure.IModelCacheKeyFactory, PerSchemaModel>().Options, schema);

    /// <summary>The statements of the EF Core model that create the outbox table and its indexes.</summary>
    public string CreateOutboxSql()
    {
        using var db = Open();
        return string.Join(';', db.Database.GenerateCreateScript().Split(';').Where(statement => statement.Contains("logbird_outbox", StringComparison.Ordinal)));
    }

    public async Task<int> Sql(string sql)
    {
        await using var db = Open();
        return await db.Database.ExecuteSqlRawAsync(sql.Replace("$outbox", Schema.Name + ".logbird_outbox", StringComparison.Ordinal));
    }

    public async Task InitializeAsync()
    {
        if (ConnectionString is null && IsRequired("postgres"))
        {
            throw new InvalidOperationException($"LOGBIRD_IT_REQUIRED names postgres, but {Variable} is not set.");
        }

        if (ConnectionString is not null)
        {
            await using var db = Open();
            await db.Database.ExecuteSqlRawAsync(db.Database.GenerateCreateScript());
        }
    }

    public async Task DisposeAsync()
    {
        if (ConnectionString is not null)
        {
            await Sql($"DROP SCHEMA {Schema.Name} CASCADE");
        }
    }

    /// <summary>The model depends on the schema name, which EF Core's model cache does not know.</summary>
    private sealed class PerSchemaModel : Microsoft.EntityFrameworkCore.Infrastructure.IModelCacheKeyFactory
    {
        public object Create(DbContext context, bool designTime)
            => (context.GetType(), designTime, ((WarehouseContext)context).SchemaName);
    }
}
