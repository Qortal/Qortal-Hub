package stamps

import "syscall"

const threadPriorityBelowNormal = ^uintptr(0) // -1

var (
	kernel32          = syscall.NewLazyDLL("kernel32.dll")
	getCurrentThread  = kernel32.NewProc("GetCurrentThread")
	setThreadPriority = kernel32.NewProc("SetThreadPriority")
)

// standBack gives this thread a low priority.
func standBack() {
	thread, _, _ := getCurrentThread.Call()
	_, _, _ = setThreadPriority.Call(thread, threadPriorityBelowNormal)
}
