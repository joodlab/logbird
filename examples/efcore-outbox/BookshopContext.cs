using System.ComponentModel.DataAnnotations;
using Logbird.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Design;

namespace Logbird.Example.EntityFrameworkCore;

/// <summary>How many copies of a book one shop holds.</summary>
internal sealed class StockItem
{
    public required string Id { get; init; }

    public required string Shop { get; init; }

    public int Quantity { get; set; }

    /// <summary>Counts changes. A concurrent change makes SaveChanges fail instead of overwriting it.</summary>
    [ConcurrencyCheck]
    public int Version { get; set; }
}

internal sealed class BookshopContext(DbContextOptions<BookshopContext> options) : DbContext(options)
{
    public const string Schema = "logbird_efcore_example";

    public DbSet<StockItem> Stock => Set<StockItem>();

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        modelBuilder.HasDefaultSchema(Schema);
        modelBuilder.Entity<StockItem>().ToTable("stock_item", table => table.HasCheckConstraint("stock_item_quantity_check", "\"Quantity\" >= 0"));
        modelBuilder.AddLogbirdOutbox();
    }

    public static void Configure(DbContextOptionsBuilder options, string? connectionString)
        => options.UseNpgsql(connectionString, npgsql => npgsql.MigrationsHistoryTable("__ef_migrations_history", Schema));
}

/// <summary>Used by <c>dotnet ef</c>, which needs the model but no database to create a migration.</summary>
internal sealed class DesignTimeFactory : IDesignTimeDbContextFactory<BookshopContext>
{
    public BookshopContext CreateDbContext(string[] args)
    {
        var options = new DbContextOptionsBuilder<BookshopContext>();
        BookshopContext.Configure(options, Environment.GetEnvironmentVariable("ConnectionStrings__Shop"));
        return new BookshopContext(options.Options);
    }
}
