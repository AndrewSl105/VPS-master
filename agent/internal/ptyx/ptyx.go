// Package ptyx opens an interactive login shell with a PTY on the host (no nsenter needed: the agent
// runs on the host itself).
package ptyx

import (
	"io"
	"os"
	"os/exec"
	"syscall"

	"github.com/creack/pty"
)

// Session is a running shell.
type Session struct {
	cmd *exec.Cmd
	tty *os.File
}

// Open starts the root user's login shell (bash if present, else sh) in a PTY of the given size.
func Open(cols, rows uint16) (*Session, error) {
	shell := "/bin/sh"
	if _, err := os.Stat("/bin/bash"); err == nil {
		shell = "/bin/bash"
	}
	cmd := exec.Command(shell, "-l")
	cmd.Dir = "/root"
	if _, err := os.Stat(cmd.Dir); err != nil {
		cmd.Dir = "/"
	}
	cmd.Env = []string{"TERM=xterm-256color", "HOME=/root", "LANG=C.UTF-8", "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"}
	tty, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: cols, Rows: rows})
	if err != nil {
		return nil, err
	}
	return &Session{cmd: cmd, tty: tty}, nil
}

// Resize changes the terminal size.
func (s *Session) Resize(cols, rows uint16) {
	_ = pty.Setsize(s.tty, &pty.Winsize{Cols: cols, Rows: rows})
}

// IO is the terminal byte stream.
func (s *Session) IO() io.ReadWriter { return s.tty }

// Close hangs up the shell and waits for it.
func (s *Session) Close() {
	_ = s.tty.Close()
	if s.cmd.Process != nil {
		_ = s.cmd.Process.Signal(syscall.SIGHUP)
	}
	_ = s.cmd.Wait()
}
