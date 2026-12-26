package main

import (
	"bufio"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

// TestMain runs the real program when TestSignal starts this binary again.
func TestMain(m *testing.M) {
	if os.Getenv("GO_BOOKING_RUN_MAIN") != "" {
		main()
		return
	}
	os.Exit(m.Run())
}

// TestSignal stops the program while a request is in progress.
func TestSignal(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows cannot send SIGTERM")
	}
	f := openTestHotel(t, config{})
	server := &http.Server{Handler: f.logbird}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go server.Serve(listener)
	t.Cleanup(func() { server.Close() })

	program := exec.CommandContext(t.Context(), os.Args[0])
	program.Env = append(os.Environ(), "GO_BOOKING_RUN_MAIN=1", "ADDR=127.0.0.1:0", "DATABASE_SCHEMA="+f.schema, "DATABASE_URL="+os.Getenv("LOGBIRD_TEST_DATABASE_URL"),
		"LOGBIRD_ENDPOINT=http://"+listener.Addr().String(), "LOGBIRD_INGEST_KEY=fictional", "LOGBIRD_READ_KEY=fictional")
	stderr, err := program.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := program.Start(); err != nil {
		t.Fatal(err)
	}
	log := bufio.NewReader(stderr)
	line, err := log.ReadString('\n')
	_, address, listening := strings.Cut(strings.TrimSpace(line), "listening address=")
	if err != nil || !listening {
		t.Fatalf("the program said %q, %v", line, err)
	}
	rest := make(chan string, 1)
	go func() {
		text, _ := io.ReadAll(log)
		rest <- string(text)
	}()

	// The request waits for this row, and the signal arrives while it does.
	holder, err := f.db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lockBooking(t.Context(), holder, "azure-hotels", "bkg_101"); err != nil {
		t.Fatal(err)
	}
	answer := make(chan string, 1)
	go func() {
		request, _ := http.NewRequestWithContext(t.Context(), "POST", "http://"+address+"/bookings/bkg_101/confirm", nil)
		request.Header.Set("Authorization", "Bearer demo-lina")
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			answer <- err.Error()
			return
		}
		defer response.Body.Close()
		body, _ := io.ReadAll(response.Body)
		answer <- response.Status + " " + strings.TrimSpace(string(body))
	}()
	waitFor(t, "the request to wait for the row", func() bool {
		return f.value("SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FROM booking%FOR UPDATE' AND pg_blocking_pids(pid) <> '{}'") != "0"
	})
	if err := program.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the program to refuse new connections", func() bool {
		connection, err := net.Dial("tcp", address)
		if err == nil {
			connection.Close()
		}
		return err != nil
	})
	if err := holder.Rollback(); err != nil {
		t.Fatal(err)
	}

	if got := <-answer; got != `200 OK {"changed":true,"id":"bkg_101","status":"confirmed"}` {
		t.Errorf("got %s", got)
	}
	text := <-rest
	if err := program.Wait(); err != nil {
		t.Errorf("%v\n%s", err, text)
	}
	if stored := f.value("SELECT count(*) FROM logbird_outbox WHERE body::json ->> 'action' = 'booking.confirmed'"); stored != "1" {
		t.Errorf("%s events", stored)
	}
}

func waitFor(t *testing.T, what string, done func() bool) {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); !done(); time.Sleep(20 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("waited too long for %s", what)
		}
	}
}
