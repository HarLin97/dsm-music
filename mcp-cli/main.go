//go:build windows

// 群晖音乐 MCP CLI：stdio ↔ Windows 命名管道的字节代理。
//
// Codex / Claude 等客户端把本进程当作标准 MCP stdio 服务启动，JSON-RPC 通过
// stdin/stdout 收发；本程序不解析协议，只把字节转发给正在运行的群晖音乐主进程。
// 独立 exe 的配置形态与 dbx-mcp.exe 一致：
//
//	[mcp_servers.dsm_music]
//	command = 'C:\...\dsm-music-mcp.exe'
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"flag"
	"fmt"
	"io"
	"os"
	"os/user"
	"strings"
	"time"

	"github.com/Microsoft/go-winio"
)

const (
	retries    = 15
	retryDelay = 200 * time.Millisecond
	pipePrefix = `\\.\pipe\dsm-music-mcp-`
)

// 必须与 electron/mcp/index.js 的 pipeName() 完全一致：
// sha256(username) 的前 12 位十六进制，username 取当前 Windows 用户名。
func pipeName() string {
	name := strings.TrimSpace(os.Getenv("USERNAME"))
	if name == "" {
		if u, err := user.Current(); err == nil {
			name = u.Username
			if i := strings.LastIndexByte(name, '\\'); i >= 0 {
				name = name[i+1:]
			}
		}
	}
	sum := sha256.Sum256([]byte(name))
	return pipePrefix + hex.EncodeToString(sum[:])[:12]
}

func logf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "[dsm-music-mcp] "+format+"\n", args...)
}

func connect(path string) io.ReadWriteCloser {
	var last error
	for i := 0; i <= retries; i++ {
		conn, err := winio.DialPipe(path, nil)
		if err == nil {
			return conn
		}
		last = err
		if i < retries {
			time.Sleep(retryDelay)
		}
	}
	logf("无法连接群晖音乐。请先启动应用，并在「设置 → MCP 服务」中启用。（%v）", last)
	os.Exit(1)
	return nil
}

func main() {
	// --pipe 只用于开发与测试；正式客户端配置不传参数。
	pipe := flag.String("pipe", "", "覆盖命名管道名（测试用）")
	flag.Parse()

	path := *pipe
	if path == "" {
		path = pipeName()
	}
	// go-winio 在内部使用 overlapped I/O，读写可以同时进行；
	// 直接 syscall.CreateFile 的同步句柄无法在同一个管道上并发读 stdin / 写 stdout。
	conn := connect(path)

	// 客户端关闭 stdin（通常是退出）时关闭管道，让应用侧结束本次 MCP 会话；
	// 应用侧关闭管道时 stdout 拷贝结束，正常退出。
	go func() {
		_, _ = io.Copy(conn, os.Stdin)
		_ = conn.Close()
	}()

	_, _ = io.Copy(os.Stdout, conn)
	os.Exit(0)
}
