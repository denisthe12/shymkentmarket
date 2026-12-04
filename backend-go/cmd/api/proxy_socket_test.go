package main

import (
	"net"
	"os"
	"path/filepath"
	"testing"
)

func proxyTestDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.Chmod(dir, os.ModeSetgid|0750); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestProxyRejectsUnsafeSocketPaths(t *testing.T) {
	for _, scenario := range []string{"directory symlink", "directory permissions", "socket symlink", "regular file", "wrong socket mode", "active socket"} {
		t.Run(scenario, func(t *testing.T) {
			dir := proxyTestDir(t)
			path := filepath.Join(dir, "api.sock")
			var err error
			switch scenario {
			case "directory symlink":
				link := filepath.Join(t.TempDir(), "link")
				err = os.Symlink(dir, link)
				dir = link
			case "directory permissions":
				err = os.Chmod(dir, os.ModeSetgid|0770)
			case "socket symlink":
				err = os.Symlink(filepath.Join(dir, "missing"), path)
			case "regular file":
				err = os.WriteFile(path, []byte("keep"), 0660)
			default:
				var conn *net.UnixListener
				conn, err = net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
				if err == nil {
					t.Cleanup(func() { _ = conn.Close() })
					if scenario == "active socket" {
						err = os.Chmod(path, 0660)
					} else {
						err = os.Chmod(path, 0666)
						conn.SetUnlinkOnClose(false)
						_ = conn.Close()
					}
				}
			}
			if err != nil {
				t.Fatal(err)
			}
			before, err := os.Lstat(dir)
			if err != nil {
				t.Fatal(err)
			}
			if scenario != "directory symlink" && scenario != "directory permissions" {
				before, err = os.Lstat(path)
				if err != nil {
					t.Fatal(err)
				}
			}
			if _, cleanup, err := openProxySocket(dir); err == nil {
				cleanup()
				t.Fatal("unsafe socket setup accepted")
			}
			afterPath := dir
			if scenario != "directory symlink" && scenario != "directory permissions" {
				afterPath = path
			}
			after, err := os.Lstat(afterPath)
			if err != nil || !os.SameFile(before, after) {
				t.Fatal("failed setup replaced an existing path")
			}
		})
	}
}

func TestProxySocketHasSingleOwner(t *testing.T) {
	dir := proxyTestDir(t)
	_, release, err := openProxySocket(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, releaseSecond, err := openProxySocket(dir); err == nil {
		releaseSecond()
		release()
		t.Fatal("second listener unexpectedly acquired the directory")
	}
	release()
	_, release, err = openProxySocket(dir)
	if err != nil {
		t.Fatal(err)
	}
	release()
}
