using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Logbird.Example.EntityFrameworkCore.Migrations
{
    /// <inheritdoc />
    public partial class CreateStock : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.EnsureSchema(
                name: "logbird_efcore_example");

            migrationBuilder.CreateTable(
                name: "stock_item",
                schema: "logbird_efcore_example",
                columns: table => new
                {
                    Id = table.Column<string>(type: "text", nullable: false),
                    Shop = table.Column<string>(type: "text", nullable: false),
                    Quantity = table.Column<int>(type: "integer", nullable: false),
                    Version = table.Column<int>(type: "integer", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_stock_item", x => x.Id);
                    table.CheckConstraint("stock_item_quantity_check", "\"Quantity\" >= 0");
                });
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "stock_item",
                schema: "logbird_efcore_example");
        }
    }
}
