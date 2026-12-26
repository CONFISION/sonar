#!/usr/bin/env python3
"""在真实 PTY 下运行子进程，并把 stdin/stdout 代理到 PTY 主端。

用途：声呐 TUI 的真实终端测试（ticket 03）。子进程的 stdin/stdout/stderr 都接在
PTY 从端上，因此它看到 `process.stdin.isTTY === true`、`process.stdout.isTTY === true`，
可以设置 raw mode；父进程/测试通过本脚本的 stdin/stdout 写入按键与读取屏幕字节流。

环境变量：
- PTY_COLS / PTY_ROWS：伪终端尺寸（默认 120×40）。
退出码：子进程退出码（子进程被信号结束时 128+signal）。
"""
import fcntl
import os
import pty
import select
import signal
import struct
import subprocess
import sys
import termios


def main() -> int:
    if len(sys.argv) < 2:
        print("usage: pty-helper.py <command> [args...]", file=sys.stderr)
        return 2
    cols = int(os.environ.get("PTY_COLS", "120"))
    rows = int(os.environ.get("PTY_ROWS", "40"))

    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

    def child_setup() -> None:
        os.setsid()
        try:
            fcntl.ioctl(0, termios.TIOCSCTTY, 0)
        except OSError:
            pass

    proc = subprocess.Popen(
        sys.argv[1:],
        stdin=slave,
        stdout=slave,
        stderr=slave,
        preexec_fn=child_setup,
        close_fds=True,
    )
    os.close(slave)

    def terminate_child(_signum=None, _frame=None) -> None:
        if proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except OSError:
                pass
        sys.exit(143)

    signal.signal(signal.SIGTERM, terminate_child)
    signal.signal(signal.SIGINT, terminate_child)

    stdin_open = True
    try:
        while True:
            fds = [master]
            if stdin_open:
                fds.append(0)
            try:
                readable, _, _ = select.select(fds, [], [], 0.05)
            except InterruptedError:
                continue
            if master in readable:
                try:
                    data = os.read(master, 65536)
                except OSError:
                    data = b""
                if data:
                    os.write(1, data)
            if stdin_open and 0 in readable:
                try:
                    data = os.read(0, 65536)
                except OSError:
                    data = b""
                if data:
                    os.write(master, data)
                else:
                    stdin_open = False
            if proc.poll() is not None:
                # 尽量排空子进程退出前写出的画面字节。
                while True:
                    try:
                        ready, _, _ = select.select([master], [], [], 0.02)
                        if not ready:
                            break
                        data = os.read(master, 65536)
                        if not data:
                            break
                        os.write(1, data)
                    except OSError:
                        break
                break
    finally:
        try:
            os.close(master)
        except OSError:
            pass
        if proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except OSError:
                pass

    code = proc.wait()
    return code if code >= 0 else 128 - code


if __name__ == "__main__":
    sys.exit(main())
