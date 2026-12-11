// Package execx runs allowlisted commands in their own process group with a clean environment.
package execx

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Path every command gets; nothing of the agent's own environment leaks in.
const cleanPath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

var envKey = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// ErrNotAllowed is returned for commands outside the allowlist.
var ErrNotAllowed = errors.New("command not allowed")

// Policy decides what may run. StackDir: `sh` may only run scripts inside it. Roots: `cat` and `tar`
// may only name paths inside them (so they can't read around the file-system roots).
type Policy struct {
	StackDir string
	Roots    []string
}

// pathsInside: every absolute path in args (also after "=", as in --file=/x) is inside a root, and no
// argument walks up with "..".
func (p Policy) pathsInside(args []string) bool {
	for _, a := range args {
		cands := []string{a}
		if i := strings.Index(a, "="); i >= 0 {
			cands = append(cands, a[i+1:])
		}
		for _, c := range cands {
			for _, seg := range strings.Split(c, "/") {
				if seg == ".." {
					return false
				}
			}
			if !strings.HasPrefix(c, "/") {
				continue
			}
			ok := false
			for _, r := range p.Roots {
				if c == r || strings.HasPrefix(c, strings.TrimSuffix(r, "/")+"/") {
					ok = true
				}
			}
			if !ok {
				return false
			}
		}
	}
	return true
}

// Check enforces the allowlist: docker, tar, cat, df, ss, ip, ufw; sh only with a script from the
// stack dir; systemctl only to start/restart/query docker.
func (p Policy) Check(cmd string, args []string) error {
	switch cmd {
	case "docker", "df", "ss", "ip", "ufw":
		return nil
	case "cat", "tar":
		if p.pathsInside(args) {
			return nil
		}
	case "sh":
		if len(args) >= 1 && p.StackDir != "" && strings.HasPrefix(args[0], strings.TrimSuffix(p.StackDir, "/")+"/") && !strings.Contains(args[0], "..") {
			return nil
		}
	case "systemctl":
		if len(args) == 2 && args[1] == "docker" && (args[0] == "restart" || args[0] == "start" || args[0] == "is-active") {
			return nil
		}
	}
	return fmt.Errorf("%w: %s", ErrNotAllowed, cmd)
}

// Spec is one command to run.
type Spec struct {
	Cmd     string
	Args    []string
	Dir     string
	Env     map[string]string
	Stdin   io.Reader // nil = no stdin
	Stdout  io.Writer
	Stderr  io.Writer
	Timeout time.Duration
}

// Proc is a started process; Signal sends to its whole process group.
type Proc struct {
	cmd    *exec.Cmd
	once   sync.Once
	done   chan struct{}
	killed bool
	mu     sync.Mutex
}

// Start launches spec in a new process group (Setpgid).
func Start(spec Spec) (*Proc, error) {
	env := []string{"PATH=" + cleanPath, "HOME=/root", "LANG=C.UTF-8"}
	for k, v := range spec.Env {
		if !envKey.MatchString(k) {
			return nil, fmt.Errorf("invalid environment variable name %q", k)
		}
		env = append(env, k+"="+v)
	}
	c := exec.Command(spec.Cmd, spec.Args...)
	c.Dir = spec.Dir
	c.Env = env
	c.Stdout = spec.Stdout
	c.Stderr = spec.Stderr
	c.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	// stdin is fed by our own goroutine through a pipe instead of exec's: a read from the panel's
	// channel can block forever, and Wait must not wait for it once the process has exited.
	var stdin io.WriteCloser
	if spec.Stdin != nil {
		w, err := c.StdinPipe()
		if err != nil {
			return nil, err
		}
		stdin = w
	}
	c.WaitDelay = 2 * time.Second
	if err := c.Start(); err != nil {
		return nil, err
	}
	if stdin != nil {
		go func() {
			_, _ = io.Copy(stdin, spec.Stdin)
			_ = stdin.Close()
		}()
	}
	p := &Proc{cmd: c, done: make(chan struct{})}
	if spec.Timeout > 0 {
		go func() {
			select {
			case <-time.After(spec.Timeout):
				p.Kill()
			case <-p.done:
			}
		}()
	}
	return p, nil
}

// Signal sends sig to the process group.
func (p *Proc) Signal(sig syscall.Signal) {
	if p.cmd.Process != nil {
		_ = syscall.Kill(-p.cmd.Process.Pid, sig)
	}
}

// Kill: TERM to the group, KILL after 5 s if still running.
func (p *Proc) Kill() {
	p.mu.Lock()
	p.killed = true
	p.mu.Unlock()
	p.Signal(syscall.SIGTERM)
	go func() {
		select {
		case <-time.After(5 * time.Second):
			p.Signal(syscall.SIGKILL)
		case <-p.done:
		}
	}()
}

// Wait returns the exit code (128+signal when killed by a signal) and the signal name.
func (p *Proc) Wait() (code int, signal string, err error) {
	err = p.cmd.Wait()
	p.once.Do(func() { close(p.done) })
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		if ws, ok := ee.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
			return 128 + int(ws.Signal()), ws.Signal().String(), nil
		}
		return ee.ExitCode(), "", nil
	}
	if err != nil {
		return -1, "", err
	}
	return 0, "", nil
}

// Run starts and waits (context cancellation kills the group).
func Run(ctx context.Context, spec Spec) (int, error) {
	p, err := Start(spec)
	if err != nil {
		return -1, err
	}
	stop := context.AfterFunc(ctx, p.Kill)
	defer stop()
	code, _, err := p.Wait()
	return code, err
}
