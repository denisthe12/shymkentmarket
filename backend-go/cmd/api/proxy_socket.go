package main

import (
	"errors"
	"net"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

func openProxySocket(dir string) (net.Listener, func(), error) {
	fail := errors.New("private proxy socket setup failed")
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode().Perm() != 0750 || info.Mode()&os.ModeSetgid == 0 {
		return nil, nil, fail
	}
	owner, statOK := info.Sys().(*syscall.Stat_t)
	if !statOK || owner.Uid != uint32(os.Geteuid()) {
		return nil, nil, fail
	}
	lock, err := os.Open(dir)
	if err != nil {
		return nil, nil, fail
	}
	ok := false
	defer func() {
		if !ok {
			_ = lock.Close()
		}
	}()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return nil, nil, fail
	}

	path := filepath.Join(dir, "api.sock")
	if existing, err := os.Lstat(path); err == nil {
		socketOwner, statOK := existing.Sys().(*syscall.Stat_t)
		if existing.Mode()&os.ModeSocket == 0 || existing.Mode().Perm() != 0660 ||
			!statOK || socketOwner.Uid != owner.Uid || socketOwner.Gid != owner.Gid {
			return nil, nil, fail
		}
		conn, err := net.DialTimeout("unix", path, time.Second)
		if err == nil {
			_ = conn.Close()
			return nil, nil, fail
		}
		if !errors.Is(err, syscall.ECONNREFUSED) || os.Remove(path) != nil {
			return nil, nil, fail
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, nil, fail
	}

	listener, err := net.Listen("unix", path)
	if err != nil {
		return nil, nil, fail
	}
	if err := os.Chmod(path, 0660); err != nil {
		_ = listener.Close()
		return nil, nil, fail
	}
	ok = true
	return listener, func() {
		_ = listener.Close()
		_ = lock.Close()
	}, nil
}
