using System;
using Microsoft.EntityFrameworkCore.Migrations;
using Npgsql.EntityFrameworkCore.PostgreSQL.Metadata;

#nullable disable

namespace Logbird.Example.EntityFrameworkCore.Migrations
{
    /// <inheritdoc />
    public partial class AddLogbirdOutbox : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "logbird_outbox",
                schema: "logbird_efcore_example",
                columns: table => new
                {
                    seq = table.Column<long>(type: "bigint", nullable: false)
                        .Annotation("Npgsql:ValueGenerationStrategy", NpgsqlValueGenerationStrategy.IdentityByDefaultColumn),
                    id = table.Column<string>(type: "text", nullable: false),
                    body = table.Column<string>(type: "text", nullable: false),
                    created_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false, defaultValueSql: "clock_timestamp()"),
                    state = table.Column<string>(type: "text", nullable: false, defaultValue: "pending"),
                    available_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false, defaultValueSql: "now()"),
                    lease_token = table.Column<string>(type: "text", nullable: true),
                    attempts = table.Column<int>(type: "integer", nullable: false, defaultValue: 0),
                    last_attempt_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    last_error = table.Column<string>(type: "text", nullable: true),
                    last_status = table.Column<int>(type: "integer", nullable: true),
                    settled_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    warnings = table.Column<string>(type: "text", nullable: true),
                    reject_code = table.Column<string>(type: "text", nullable: true),
                    resolved_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    corrected_by = table.Column<string>(type: "text", nullable: true),
                    dismiss_reason = table.Column<string>(type: "text", nullable: true)
                },
                constraints: table =>
                {
                    table.PrimaryKey("logbird_outbox_pkey", x => x.seq);
                    table.UniqueConstraint("logbird_outbox_id_key", x => x.id);
                    table.CheckConstraint("logbird_outbox_state_check", "state IN ('pending', 'delivered', 'rejected')");
                });

            migrationBuilder.CreateIndex(
                name: "logbird_outbox_delivered_idx",
                schema: "logbird_efcore_example",
                table: "logbird_outbox",
                columns: new[] { "settled_at", "seq" },
                filter: "state = 'delivered'");

            migrationBuilder.CreateIndex(
                name: "logbird_outbox_pending_idx",
                schema: "logbird_efcore_example",
                table: "logbird_outbox",
                columns: new[] { "available_at", "seq" },
                filter: "state = 'pending'");

            migrationBuilder.CreateIndex(
                name: "logbird_outbox_rejected_idx",
                schema: "logbird_efcore_example",
                table: "logbird_outbox",
                column: "seq",
                filter: "state = 'rejected'");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "logbird_outbox",
                schema: "logbird_efcore_example");
        }
    }
}
