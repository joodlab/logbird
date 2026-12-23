package outbox

import (
	"os"
	"strings"
	"testing"
)

// TestSchemaMatchesTypeScript keeps both packages able to use one table.
func TestSchemaMatchesTypeScript(t *testing.T) {
	source, err := os.ReadFile("../../../packages/integrations/outbox/src/sql.ts")
	if err != nil {
		t.Fatal(err)
	}
	_, rest, _ := strings.Cut(string(source), "return `CREATE TABLE ")
	statement, _, found := strings.Cut(rest, "`;")
	if !found {
		t.Fatal("the statement moved")
	}
	want := strings.NewReplacer("${quoted}", `"audit"."events_out"`, "${name}", "events_out").Replace("CREATE TABLE " + statement)
	got, err := SchemaSQL("audit.events_out")
	if err != nil || got != want {
		t.Errorf("%v\ngot  %s\nwant %s", err, got, want)
	}
}

func TestTableNames(t *testing.T) {
	for table, valid := range map[string]bool{"": true, "a.b": true, "outbox_2": true, `a"; DROP TABLE b`: false, "A": false, "a.b.c": false, strings.Repeat("a", 42): false} {
		if _, err := New(nil, Config{Table: table}); (err == nil) != valid {
			t.Errorf("%q: %v", table, err)
		}
	}
	if _, err := New(nil, Config{BatchSize: 1001}); err == nil {
		t.Error("a batch of 1001 was accepted")
	}
}
