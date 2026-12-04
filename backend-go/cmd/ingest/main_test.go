package main

import (
	"flag"
	"io"
	"os"
	"strings"
	"testing"
)

func TestConfigurationFailureStructuredPrivacy(t *testing.T) {
	oldArgs, oldFlags, oldStderr := os.Args, flag.CommandLine, os.Stderr
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		os.Args, flag.CommandLine, os.Stderr = oldArgs, oldFlags, oldStderr
		_ = r.Close()
		_ = w.Close()
	}()
	os.Args = []string{"ingest", "--bundle", "harmless"}
	flag.CommandLine = flag.NewFlagSet("ingest", flag.ContinueOnError)
	os.Stderr = w
	t.Setenv("APP_ENV", "test")
	const secret = "invalid-private-credential-c7aed213571b7af3"
	t.Setenv("INGEST_DATABASE_URL", secret)
	if run() == nil {
		t.Fatal("missing invalid config failure")
	}
	_ = w.Close()
	raw, _ := io.ReadAll(r)
	if strings.Contains(string(raw), secret) || !strings.Contains(string(raw), `"error_code":"ingestion_configuration_failed"`) || !strings.Contains(string(raw), `"mode":"dry_run"`) {
		t.Fatal("unsafe or missing structured ingestion failure")
	}
}

func TestApplyRevalidationPreflightBeforeConnection(t *testing.T) {
	oldArgs, oldFlags := os.Args, flag.CommandLine
	defer func() { os.Args, flag.CommandLine = oldArgs, oldFlags }()
	t.Setenv("APP_ENV", "test")
	t.Setenv("FRONTEND_REVALIDATE_URL", "")
	t.Setenv("REVALIDATE_HMAC_SECRET", "")
	t.Setenv("INGEST_DATABASE_URL", "invalid-test-only-value")
	for _, apply := range []bool{false, true} {
		os.Args = []string{"ingest", "--bundle", "unused"}
		if apply {
			os.Args = append(os.Args, "--apply")
		}
		flag.CommandLine = flag.NewFlagSet("ingest", flag.ContinueOnError)
		err := run()
		want := "INGEST_DATABASE_URL missing or invalid"
		if apply {
			want = "revalidation configuration invalid"
		}
		if err == nil || err.Error() != want {
			t.Fatal("notification preflight/dry-run behavior changed")
		}
	}
}

func TestRevalidateDisabledOptOut(t *testing.T) {
	const disabledLine = "revalidation disabled by REVALIDATE_DISABLED=1"
	for _, tc := range []struct {
		name, flagValue string
		apply           bool
		wantErr         string
		wantLine        bool
	}{
		{"apply without flag keeps failing", "", true, "revalidation configuration invalid", false},
		{"apply with 1 skips revalidation", "1", true, "INGEST_DATABASE_URL missing or invalid", true},
		{"apply with true is not an opt-out", "true", true, "revalidation configuration invalid", false},
		{"apply with 0 is not an opt-out", "0", true, "revalidation configuration invalid", false},
		{"dry run ignores the flag", "1", false, "INGEST_DATABASE_URL missing or invalid", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			oldArgs, oldFlags, oldStderr := os.Args, flag.CommandLine, os.Stderr
			r, w, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}
			defer func() {
				os.Args, flag.CommandLine, os.Stderr = oldArgs, oldFlags, oldStderr
				_ = r.Close()
				_ = w.Close()
			}()
			os.Args = []string{"ingest", "--bundle", "unused"}
			if tc.apply {
				os.Args = append(os.Args, "--apply")
			}
			flag.CommandLine = flag.NewFlagSet("ingest", flag.ContinueOnError)
			os.Stderr = w
			t.Setenv("APP_ENV", "production")
			t.Setenv("INGEST_PRODUCTION_APPLY_CONFIRM", "1")
			t.Setenv("FRONTEND_REVALIDATE_URL", "")
			t.Setenv("REVALIDATE_HMAC_SECRET", "")
			t.Setenv("REVALIDATE_DISABLED", tc.flagValue)
			t.Setenv("INGEST_DATABASE_URL", "invalid-test-only-value")
			err = run()
			_ = w.Close()
			raw, _ := io.ReadAll(r)
			if err == nil || err.Error() != tc.wantErr {
				t.Fatalf("unexpected error: %v", err)
			}
			if got := strings.Contains(string(raw), disabledLine); got != tc.wantLine {
				t.Fatalf("disabled log line present=%v, want %v", got, tc.wantLine)
			}
		})
	}
}
