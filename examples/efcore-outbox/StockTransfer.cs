using System.Globalization;
using Logbird.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore;

namespace Logbird.Example.EntityFrameworkCore;

internal sealed class StockTransfer(BookshopContext db, AuditOutbox<BookshopContext> outbox)
{
    /// <summary>Moves copies between two shops, and records the move in the same transaction.</summary>
    public async Task<string> MoveAsync(string fromId, string toId, int copies)
    {
        var from = await db.Stock.SingleAsync(item => item.Id == fromId);
        var to = await db.Stock.SingleAsync(item => item.Id == toId);
        from.Quantity -= copies;
        to.Quantity += copies;

        var moved = new AuditEvent("stock.moved")
        {
            Actor = AuditActor.User("usr_noor", name: "Noor Fictional"),
            Tenant = new AuditTenant("harbor-books") { Name = "Harbor Books" },
        };
        moved.Metadata["copies"] = copies;
        foreach (var item in new[] { from, to })
        {
            item.Version++;
            Record(moved, item);
        }

        // Stored by the SaveChanges below, with the two updates or not at all.
        var eventId = outbox.Add(db, moved);
        await db.SaveChangesAsync();
        outbox.Wake();
        return eventId;
    }

    /// <summary>
    /// Says which record each change belongs to and the version the record has after it. Commit stays unset: this
    /// code has no transaction of its own to name. The outbox guide shows how.
    /// </summary>
    private void Record(AuditEvent auditEvent, StockItem item)
    {
        auditEvent.Targets.Add(new AuditTarget("stock_item", item.Id) { Name = item.Shop });
        var entry = db.Entry(item);
        var record = new ChangeRecord("stock_item", item.Id) { Version = item.Version.ToString(CultureInfo.InvariantCulture) };
        foreach (var change in AuditChanges.Between(entry.OriginalValues, entry.CurrentValues, new ChangesOptions { Only = ["quantity"], Record = record }))
        {
            auditEvent.Changes.Add(change);
        }
    }
}
