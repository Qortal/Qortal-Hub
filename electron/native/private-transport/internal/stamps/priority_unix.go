//go:build !windows

package stamps

import "syscall"

// standBack gives this thread a low priority; on macOS the whole process gets it.
func standBack() { _ = syscall.Setpriority(syscall.PRIO_PROCESS, 0, 10) }
