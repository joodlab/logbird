// Command go-booking is a fictional hotel with two tenants that records its changes in Logbird.
package main

import (
	"cmp"
	"context"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"
)

func main() {
	if err := run(); err != nil {
		slog.Error("stopped", "error", err)
		os.Exit(1)
	}
}

func run() error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	values := map[string]string{}
	for _, name := range []string{"DATABASE_URL", "LOGBIRD_ENDPOINT", "LOGBIRD_INGEST_KEY", "LOGBIRD_READ_KEY"} {
		if values[name] = os.Getenv(name); values[name] == "" {
			return fmt.Errorf("set %s (see examples/go-booking/README.md)", name)
		}
	}
	hotel, err := openHotel(config{
		databaseURL: values["DATABASE_URL"],
		schema:      cmp.Or(os.Getenv("DATABASE_SCHEMA"), "logbird_go_demo"),
		endpoint:    values["LOGBIRD_ENDPOINT"],
		ingestKey:   values["LOGBIRD_INGEST_KEY"],
		readKey:     values["LOGBIRD_READ_KEY"],
		sendMail:    demoMail,
	})
	if err != nil {
		return err
	}
	defer hotel.db.Close()
	if err := hotel.setup(ctx); err != nil {
		return err
	}
	return hotel.serve(ctx, cmp.Or(os.Getenv("ADDR"), "127.0.0.1:8080"))
}

// serve runs the API and the workers until ctx ends. Then it finishes the requests in progress before the workers, so
// that the last events are already stored. What is still pending is sent after the next start.
func (h *hotel) serve(ctx context.Context, address string) error {
	listener, err := net.Listen("tcp", address)
	if err != nil {
		return err
	}
	working, stopWorkers := context.WithCancel(context.WithoutCancel(ctx))
	var workers sync.WaitGroup
	workers.Go(func() { h.runWorkers(working) })
	defer workers.Wait()
	defer stopWorkers()

	server := &http.Server{Handler: h.handler(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 45 * time.Second, IdleTimeout: time.Minute}
	failed := make(chan error, 1)
	go func() { failed <- server.Serve(listener) }()
	slog.Info("listening", "address", listener.Addr().String())
	select {
	case err := <-failed:
		return err
	case <-ctx.Done():
	}
	closing, cancel := context.WithTimeout(context.WithoutCancel(ctx), 20*time.Second)
	defer cancel()
	return server.Shutdown(closing)
}
