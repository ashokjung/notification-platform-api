import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';

/** A TCP proxy that can cut and refuse connections, to imitate a broker outage. */
export class FlakyProxy {
  private readonly sockets = new Set<Socket>();
  private down = false;

  private constructor(
    private readonly server: Server,
    readonly url: string,
  ) {}

  static async to(target: string): Promise<FlakyProxy> {
    const upstream = new URL(target);
    const server = createServer((client) => {
      if (proxy.down) return void client.destroy();
      const remote = connect(Number(upstream.port), upstream.hostname);
      for (const [a, b] of [
        [client, remote],
        [remote, client],
      ] as const) {
        proxy.sockets.add(a);
        a.on('error', () => undefined);
        a.on('close', () => {
          proxy.sockets.delete(a);
          b.destroy();
        });
        a.pipe(b);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = new URL(target);
    url.hostname = '127.0.0.1';
    url.port = String((server.address() as AddressInfo).port);
    const proxy: FlakyProxy = new FlakyProxy(server, url.toString());
    return proxy;
  }

  goDown(): void {
    this.down = true;
    for (const socket of this.sockets) socket.destroy();
  }

  comeBack(): void {
    this.down = false;
  }

  close(): void {
    this.goDown();
    this.server.close();
  }
}
