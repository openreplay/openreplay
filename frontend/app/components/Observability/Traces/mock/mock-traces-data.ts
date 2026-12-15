import {
  type Span,
  type SpanKind,
  type Trace,
  type TraceLogLine,
  assembleTrace,
} from '../traces-model';

/* A shop's traces, generated per minute from a seed, so any window reads the
   same requests on every ask and the newest minute keeps filling in. Two
   stories run relative to now: the payment provider timing out 23 to 19
   minutes ago (checkouts wait 3 s on Stripe, retry, fail 504) and the search
   index lagging 70 to 50 minutes ago (bulk writes and searches slow down). */

const MIN = 60_000;

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const fnv = (text: string, salt = 0) => {
  let h = (2166136261 ^ salt) >>> 0;
  for (let i = 0; i < text.length; i++)
    h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0;
  return h;
};
const hex8 = (n: number) => n.toString(16).padStart(8, '0');
const between = (rnd: () => number, lo: number, hi: number) =>
  lo + rnd() * (hi - lo);

const SERVICES: Record<
  string,
  { namespace: string; pods: string[]; version: string; lang: string }
> = {
  web: { namespace: 'browser', pods: [''], version: '4.12.0', lang: 'webjs' },
  'api-gateway': {
    namespace: 'edge',
    pods: ['api-gateway-7d9f-2kq4x', 'api-gateway-7d9f-8vn2c'],
    version: '2.4.1',
    lang: 'nodejs',
  },
  'checkout-api': {
    namespace: 'shop',
    pods: ['checkout-api-5c4b-xr7tp', 'checkout-api-5c4b-m2l9d'],
    version: '1.31.2',
    lang: 'nodejs',
  },
  'catalog-api': {
    namespace: 'shop',
    pods: ['catalog-api-6f8d-q4wzn', 'catalog-api-6f8d-p7hcs'],
    version: '3.8.0',
    lang: 'nodejs',
  },
  auth: {
    namespace: 'platform',
    pods: ['auth-84c2-ftx5v'],
    version: '5.2.3',
    lang: 'nodejs',
  },
  'payments-worker': {
    namespace: 'payments',
    pods: ['payments-worker-9b1a-k3m8z'],
    version: '0.19.4',
    lang: 'nodejs',
  },
  'search-indexer': {
    namespace: 'search',
    pods: ['search-indexer-0'],
    version: '1.6.0',
    lang: 'java',
  },
  notifications: {
    namespace: 'platform',
    pods: ['notifications-77e1-vb2kq'],
    version: '2.0.7',
    lang: 'nodejs',
  },
};

function scopeOf(service: string, kind: SpanKind, peer?: string) {
  if (service === 'web')
    return { name: '@openreplay/tracker', version: '20.0.1' };
  if (peer === 'postgres')
    return { name: '@opentelemetry/instrumentation-pg', version: '0.49.0' };
  if (peer === 'redis')
    return {
      name: '@opentelemetry/instrumentation-ioredis',
      version: '0.46.0',
    };
  if (peer === 'kafka' || kind === 'consumer' || kind === 'producer')
    return { name: '@opentelemetry/instrumentation-kafkajs', version: '0.6.0' };
  if (service === 'search-indexer')
    return {
      name: 'io.opentelemetry.elasticsearch-rest-7.0',
      version: '2.10.0',
    };
  if (kind === 'internal') return { name: 'checkout', version: '1.31.2' };
  return { name: '@opentelemetry/instrumentation-http', version: '0.55.0' };
}

interface Ctx {
  rnd: () => number;
  traceId: string;
  spans: Span[];
  env: string;
  seq: number;
}

function newSpan(
  c: Ctx,
  parent: Span | null,
  service: string,
  name: string,
  kind: SpanKind,
  start: number,
  attrs: Record<string, string | number> = {},
  peer?: string,
): Span {
  const info = SERVICES[service] ?? SERVICES['api-gateway'];
  const pod = info.pods[fnv(c.traceId, c.seq + 13) % info.pods.length];
  const span: Span = {
    traceId: c.traceId,
    spanId: hex8(fnv(c.traceId, c.seq)) + hex8(fnv(c.traceId, c.seq + 7919)),
    parentId: parent ? parent.spanId : null,
    service,
    name,
    kind,
    start,
    duration: 0,
    status: 'unset',
    attrs: Object.fromEntries(
      Object.entries(attrs).map(([k, v]) => [k, String(v)]),
    ),
    resource: Object.fromEntries(
      Object.entries({
        'service.name': service,
        'service.version': info.version,
        'deployment.environment.name': c.env,
        'k8s.namespace.name': info.namespace,
        'k8s.pod.name': pod,
        'telemetry.sdk.language': info.lang,
        'cloud.region': 'eu-west-1',
      }).filter(([, v]) => v !== ''),
    ),
    scope: scopeOf(service, kind, peer),
    events: [],
    peer,
    env: c.env,
    pod: pod || undefined,
  };
  c.seq += 1;
  c.spans.push(span);
  return span;
}

const end = (s: Span) => s.start + s.duration;
const close = (s: Span, at: number) => {
  s.duration = Math.max(0.05, at - s.start);
};
const setAttr = (s: Span, k: string, v: string | number) => {
  s.attrs[k] = String(v);
};

function fail(s: Span, type: string, message: string, stack?: string) {
  s.status = 'error';
  s.statusMessage = message;
  s.events.push({
    ts: end(s),
    name: 'exception',
    attrs: {
      'exception.type': type,
      'exception.message': message,
      ...(stack ? { 'exception.stacktrace': stack } : {}),
    },
  });
}

function db(
  c: Ctx,
  parent: Span,
  service: string,
  at: number,
  system: 'postgresql' | 'redis' | 'elasticsearch',
  op: string,
  target: string,
  ms: number,
  query?: string,
): Span {
  const peer = system === 'postgresql' ? 'postgres' : system;
  const s = newSpan(
    c,
    parent,
    service,
    system === 'redis' ? `${op} ${target.split(':')[0]}` : `${op} ${target}`,
    'client',
    at,
    {
      'db.system.name': system,
      'db.operation.name': op,
      ...(system === 'postgresql'
        ? {
            'db.collection.name': target.split('.')[1] ?? target,
            'db.namespace': target.split('.')[0] ?? 'public',
            'server.address': 'postgres.infra.svc',
          }
        : {}),
      ...(system === 'redis'
        ? {
            'db.query.text': `${op} ${target}`,
            'server.address': 'redis.infra.svc',
          }
        : {}),
      ...(system === 'elasticsearch'
        ? {
            'url.full': `http://elasticsearch.search.svc:9200${target}`,
            'server.address': 'elasticsearch.search.svc',
          }
        : {}),
      ...(query ? { 'db.query.text': query } : {}),
    },
    peer,
  );
  close(s, at + ms);
  return s;
}

function external(
  c: Ctx,
  parent: Span,
  service: string,
  at: number,
  peer: string,
  host: string,
  method: string,
  path: string,
  ms: number,
  status: number,
): Span {
  const s = newSpan(
    c,
    parent,
    service,
    `${method} ${path}`,
    'client',
    at,
    {
      'http.request.method': method,
      'url.full': `https://${host}${path}`,
      'server.address': host,
      'http.response.status_code': status,
    },
    peer,
  );
  close(s, at + ms);
  return s;
}

function serve(
  c: Ctx,
  parent: Span | null,
  service: string,
  at: number,
  method: string,
  route: string,
  status = 200,
): Span {
  const s = newSpan(c, parent, service, `${method} ${route}`, 'server', at, {
    'http.request.method': method,
    'http.route': route,
    'url.path': route.replace(
      '{sku}',
      `SKU-${1000 + Math.floor(c.rnd() * 900)}`,
    ),
    'http.response.status_code': status,
  });
  if (service !== 'api-gateway' && fnv(s.spanId, 41) % 3 === 0)
    s.events.push({
      ts: at + 0.1,
      name: 'feature_flag.evaluation',
      attrs: {
        'feature_flag.key': 'new-checkout-flow',
        'feature_flag.provider.name': 'flagd',
        'feature_flag.result.variant': fnv(s.spanId, 43) % 2 ? 'on' : 'off',
      },
    });
  return s;
}

type Shape =
  | 'checkout'
  | 'product'
  | 'search'
  | 'login'
  | 'orders'
  | 'webhook'
  | 'index'
  | 'email';

interface Opts {
  session?: { id: string; userId: string };
  timeout?: boolean;
  lag?: boolean;
}

const ROUTE: Record<
  Shape,
  { method: string; route: string; page: string } | null
> = {
  checkout: { method: 'POST', route: '/api/checkout', page: '/checkout' },
  product: {
    method: 'GET',
    route: '/api/products/{sku}',
    page: '/products/{sku}',
  },
  search: { method: 'GET', route: '/api/search', page: '/search' },
  login: { method: 'POST', route: '/api/auth/login', page: '/account' },
  orders: { method: 'GET', route: '/api/orders', page: '/orders' },
  webhook: null,
  index: null,
  email: null,
};

const TIMEOUT_STACK =
  'ProviderTimeoutError: stripe did not answer in 3000ms\n    at capture (src/payments/stripe.ts:88:11)\n    at async PaymentService.authorise (src/payments/service.ts:41:5)\n    at async CheckoutController.submit (src/checkout/controller.ts:63:7)';

function behind(
  c: Ctx,
  shape: Shape,
  parent: Span,
  at: number,
  o: Opts,
): { at: number; status: number } {
  const r = c.rnd;
  let t = at;
  switch (shape) {
    case 'checkout': {
      const api = serve(
        c,
        parent,
        'checkout-api',
        t + between(r, 0.3, 1.2),
        'POST',
        '/api/checkout',
        201,
      );
      t = api.start + between(r, 0.2, 0.8);
      const auth = serve(c, api, 'auth', t, 'GET', '/internal/verify');
      const authDb = db(
        c,
        auth,
        'auth',
        auth.start + 0.4,
        'redis',
        'GET',
        `session:${hex8(fnv(c.traceId, 3)).slice(0, 6)}`,
        between(r, 0.3, 1.4),
      );
      close(auth, end(authDb) + between(r, 0.4, 1.5));
      const cart = db(
        c,
        api,
        'checkout-api',
        t + 0.1,
        'postgresql',
        'SELECT',
        'shop.carts',
        between(r, 2, 9),
        'SELECT * FROM carts WHERE id = $1',
      );
      t = Math.max(end(auth), end(cart)) + 0.3;
      const stock = serve(
        c,
        api,
        'catalog-api',
        t,
        'POST',
        '/internal/stock/reserve',
      );
      const upd = db(
        c,
        stock,
        'catalog-api',
        stock.start + 0.5,
        'postgresql',
        'UPDATE',
        'shop.products',
        between(r, 3, 14),
        'UPDATE products SET reserved = reserved + $1 WHERE sku = $2',
      );
      close(stock, end(upd) + between(r, 0.5, 2));
      t = end(stock) + 0.4;
      if (o.timeout) {
        const first = external(
          c,
          api,
          'checkout-api',
          t,
          'stripe',
          'api.stripe.com',
          'POST',
          '/v1/payment_intents',
          3000 + between(r, 0, 4),
          504,
        );
        fail(
          first,
          'ProviderTimeoutError',
          'stripe did not answer in 3000ms',
          TIMEOUT_STACK,
        );
        const retry = newSpan(
          c,
          api,
          'checkout-api',
          'retry payment capture',
          'internal',
          end(first) + 0.5,
          { 'code.function': 'PaymentService.retry', 'retry.attempt': 2 },
        );
        const second = external(
          c,
          retry,
          'checkout-api',
          retry.start + 0.3,
          'stripe',
          'api.stripe.com',
          'POST',
          '/v1/payment_intents',
          3000 + between(r, 0, 4),
          504,
        );
        fail(
          second,
          'ProviderTimeoutError',
          'stripe did not answer in 3000ms',
          TIMEOUT_STACK,
        );
        close(retry, end(second) + 0.4);
        fail(
          retry,
          'ProviderTimeoutError',
          'payment capture gave up after 2 attempts',
        );
        setAttr(api, 'http.response.status_code', 504);
        close(api, end(retry) + between(r, 0.5, 2));
        fail(
          api,
          'ProviderTimeoutError',
          'Payment provider timeout after 3000ms',
        );
        return { at: end(api), status: 504 };
      }
      const pay = external(
        c,
        api,
        'checkout-api',
        t,
        'stripe',
        'api.stripe.com',
        'POST',
        '/v1/payment_intents',
        between(r, 240, 720),
        200,
      );
      t = end(pay) + 0.3;
      t =
        end(
          db(
            c,
            api,
            'checkout-api',
            t,
            'postgresql',
            'INSERT',
            'shop.orders',
            between(r, 3, 11),
            'INSERT INTO orders (user_id, total, status) VALUES ($1, $2, $3)',
          ),
        ) + 0.2;
      const pub = newSpan(
        c,
        api,
        'checkout-api',
        'order.created publish',
        'producer',
        t,
        {
          'messaging.system': 'kafka',
          'messaging.destination.name': 'order.created',
          'messaging.operation.type': 'publish',
        },
        'kafka',
      );
      close(pub, t + between(r, 0.8, 3));
      close(api, end(pub) + between(r, 0.4, 1.6));
      const mail = newSpan(
        c,
        pub,
        'notifications',
        'order.created process',
        'consumer',
        end(pub) + between(r, 4, 40),
        {
          'messaging.system': 'kafka',
          'messaging.destination.name': 'order.created',
          'messaging.operation.type': 'process',
        },
      );
      const send = external(
        c,
        mail,
        'notifications',
        mail.start + 1,
        'sendgrid',
        'api.sendgrid.com',
        'POST',
        '/v3/mail/send',
        between(r, 60, 180),
        202,
      );
      close(mail, end(send) + between(r, 0.5, 2));
      return { at: end(api), status: 201 };
    }
    case 'product': {
      const api = serve(
        c,
        parent,
        'catalog-api',
        t + between(r, 0.3, 1),
        'GET',
        '/api/products/{sku}',
      );
      t = api.start + 0.3;
      const sku = String(api.attrs['url.path']).split('/').pop() ?? 'SKU-1000';
      const cache = db(
        c,
        api,
        'catalog-api',
        t,
        'redis',
        'GET',
        `product:${sku}`,
        between(r, 0.2, 1.6),
      );
      t = end(cache) + 0.2;
      if (fnv(c.traceId, 53) % 3 === 0) {
        const price = newSpan(
          c,
          api,
          'catalog-api',
          'pricing.PriceService/GetPrice',
          'client',
          t,
          {
            'rpc.system': 'grpc',
            'rpc.service': 'pricing.PriceService',
            'rpc.method': 'GetPrice',
            'rpc.grpc.status_code': 0,
            'server.address': 'pricing.internal',
          },
          'pricing',
        );
        close(price, t + 1.5 + (fnv(c.traceId, 55) % 60) / 10);
        t = end(price) + 0.2;
      }
      if (r() < 0.32) {
        setAttr(cache, 'db.response.returned_rows', 0);
        const sel = db(
          c,
          api,
          'catalog-api',
          t,
          'postgresql',
          'SELECT',
          'shop.products',
          between(r, 4, 22),
          'SELECT * FROM products WHERE sku = $1',
        );
        t = end(sel) + 0.2;
        if (r() < 0.045) {
          fail(
            sel,
            'SerializationFailure',
            'could not serialize access due to concurrent update on products',
          );
          setAttr(api, 'http.response.status_code', 500);
          close(api, t + 0.6);
          fail(
            api,
            'SerializationFailure',
            'could not serialize access due to concurrent update on products',
          );
          return { at: end(api), status: 500 };
        }
        t =
          end(
            db(
              c,
              api,
              'catalog-api',
              t,
              'redis',
              'SET',
              `product:${sku}`,
              between(r, 0.2, 1),
            ),
          ) + 0.1;
      }
      close(api, t + between(r, 0.3, 2));
      return { at: end(api), status: 200 };
    }
    case 'search': {
      const api = serve(
        c,
        parent,
        'catalog-api',
        t + between(r, 0.3, 1),
        'GET',
        '/api/search',
      );
      const es = db(
        c,
        api,
        'catalog-api',
        api.start + 0.5,
        'elasticsearch',
        'POST',
        '/products/_search',
        o.lag ? between(r, 380, 1500) : between(r, 18, 130),
      );
      const sug = db(
        c,
        api,
        'catalog-api',
        api.start + 0.7,
        'elasticsearch',
        'POST',
        '/suggestions/_search',
        o.lag ? between(r, 200, 900) : between(r, 8, 60),
      );
      close(api, Math.max(end(es), end(sug)) + between(r, 0.5, 3));
      return { at: end(api), status: 200 };
    }
    case 'login': {
      const bad = r() < 0.05;
      const api = serve(
        c,
        parent,
        'auth',
        t + between(r, 0.3, 1),
        'POST',
        '/api/auth/login',
        bad ? 401 : 200,
      );
      t =
        end(
          db(
            c,
            api,
            'auth',
            api.start + 0.4,
            'postgresql',
            'SELECT',
            'platform.users',
            between(r, 2, 8),
            'SELECT id, password_hash FROM users WHERE email = $1',
          ),
        ) + 0.2;
      const hash = newSpan(
        c,
        api,
        'auth',
        'bcrypt.compare',
        fnv(c.traceId, 47) % 3 === 0 ? 'unspecified' : 'internal',
        t,
        { 'code.function': 'verifyPassword' },
      );
      close(hash, t + between(r, 48, 92));
      t = end(hash) + 0.2;
      if (!bad)
        t =
          end(
            db(
              c,
              api,
              'auth',
              t,
              'redis',
              'SET',
              `session:${hex8(fnv(c.traceId, 5)).slice(0, 6)}`,
              between(r, 0.3, 1.2),
            ),
          ) + 0.2;
      close(api, t + between(r, 0.4, 1.5));
      return { at: end(api), status: bad ? 401 : 200 };
    }
    case 'orders': {
      const api = serve(
        c,
        parent,
        'checkout-api',
        t + between(r, 0.3, 1),
        'GET',
        '/api/orders',
      );
      const slow = r() < 0.04;
      const sel = db(
        c,
        api,
        'checkout-api',
        api.start + 0.4,
        'postgresql',
        'SELECT',
        'shop.orders',
        slow ? between(r, 780, 2600) : between(r, 4, 28),
        'SELECT * FROM orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20',
      );
      let t2 = end(sel);
      if (fnv(c.traceId, 37) % 4 === 0) {
        const n = 6 + (fnv(c.traceId, 39) % 12);
        for (let i = 0; i < n; i++)
          t2 = end(
            db(
              c,
              api,
              'checkout-api',
              t2 + 0.2,
              'postgresql',
              'SELECT',
              'shop.order_items',
              between(r, 2, 7),
              'SELECT * FROM order_items WHERE order_id = $1',
            ),
          );
      }
      if (fnv(c.traceId, 57) % 5 === 0) {
        const gql = newSpan(
          c,
          api,
          'checkout-api',
          'query OrderHistory',
          'internal',
          t2 + 0.2,
          {
            'graphql.operation.type': 'query',
            'graphql.operation.name': 'OrderHistory',
            'graphql.document':
              'query OrderHistory($first: Int) { orders(first: $first) { id total status } }',
          },
        );
        close(gql, gql.start + 2 + (fnv(c.traceId, 59) % 80) / 10);
        t2 = end(gql);
      }
      close(api, t2 + between(r, 0.5, 2.5));
      return { at: end(api), status: 200 };
    }
    default:
      return { at, status: 200 };
  }
}

const WAY_TO_FAIL: Record<number, [string, string]> = {
  500: ['UnhandledException', 'unexpected error while handling the request'],
  502: ['BadGatewayError', 'the upstream closed the connection'],
  503: ['ServiceUnavailable', 'the service shed the request under load'],
  504: ['GatewayTimeout', 'no answer from the upstream in time'],
};

/** headers and bodies, when the SDK was set to capture them: about two HTTP
    spans in three, secrets redacted at the source */
function captureHttp(s: Span) {
  const method = s.attrs['http.request.method'];
  if (!method || fnv(s.spanId, 53) % 100 >= 68) return;
  const code = Number(s.attrs['http.response.status_code'] ?? 0);
  const route = s.attrs['http.route'] ?? s.name.split(' ')[1] ?? '';
  const bodies = fnv(s.spanId, 59) % 5 !== 0;
  const n = fnv(s.traceId, 61);
  const j = (v: unknown) => JSON.stringify(v, null, 2);
  let reqBody: string | undefined;
  let resBody: string | undefined;
  if (route.includes('/checkout')) {
    reqBody = j({
      cartId: `cart_${hex8(n).slice(0, 6)}`,
      paymentMethod: 'card',
      currency: 'USD',
    });
    resBody = j({
      orderId: `ord_${hex8(n).slice(2, 8)}`,
      status: 'confirmed',
      total: 129 + (n % 400),
    });
  } else if (route.includes('/products')) {
    resBody = j({
      sku: 'SKU-1042',
      name: 'Trail runner',
      price: 89 + (n % 60),
      inStock: n % 7 !== 0,
    });
  } else if (route.includes('/search')) {
    s.attrs['url.query'] =
      `q=${['running+shoes', 'rain+jacket', 'backpack+30l'][n % 3]}&page=1`;
    resBody = j({
      total: 40 + (n % 300),
      items: [{ sku: 'SKU-1042', score: 0.94 }],
    });
  } else if (route.includes('/auth/login')) {
    reqBody = j({ email: '[redacted]', password: '[redacted]' });
    resBody = j({ token: '[redacted]', expiresIn: 3600 });
  } else if (route.includes('/payment_intents')) {
    reqBody =
      'amount=12900&currency=usd&confirm=true&payment_method=[redacted]';
    resBody = j({ id: `pi_${hex8(n)}`, status: 'succeeded' });
  }
  if (code >= 400)
    resBody = j({
      error: { status: code, message: s.statusMessage ?? 'request failed' },
    });
  if (reqBody)
    s.attrs['http.request.header.content-type'] = reqBody.startsWith('{')
      ? 'application/json'
      : 'application/x-www-form-urlencoded';
  s.attrs['http.request.header.accept'] = 'application/json';
  s.attrs['http.request.header.traceparent'] = `00-${s.traceId}-${s.spanId}-01`;
  if (s.peer) s.attrs['http.request.header.authorization'] = '[redacted]';
  s.attrs['http.response.header.x-request-id'] = hex8(fnv(s.spanId, 67));
  if (resBody)
    s.attrs['http.response.header.content-type'] = 'application/json';
  if (bodies && reqBody) s.attrs['http.request.body'] = reqBody;
  if (bodies && resBody) s.attrs['http.response.body'] = resBody;
}

function buildTrace(
  traceId: string,
  shape: Shape,
  t0: number,
  seed: number,
  o: Opts,
  flaky503: boolean,
): Trace {
  const c: Ctx = {
    rnd: mulberry32(seed),
    traceId,
    spans: [],
    env: fnv(traceId, 11) % 100 < 8 ? 'staging' : 'production',
    seq: 1,
  };
  const r = c.rnd;
  const route = ROUTE[shape];
  if (route) {
    const sku = `SKU-${1000 + (fnv(traceId, 17) % 900)}`;
    let browser: Span | null = null;
    if (o.session) {
      browser = newSpan(
        c,
        null,
        'web',
        `${route.method} ${route.route}`,
        'client',
        t0,
        {
          'http.request.method': route.method,
          'url.full': `https://shop.acme.com${route.route.replace('{sku}', sku)}`,
          'server.address': 'shop.acme.com',
          'openreplay.session.id': o.session.id,
          'user.id': o.session.userId,
          'url.path': route.page.replace('{sku}', sku),
        },
      );
    }
    const gw = serve(
      c,
      browser,
      'api-gateway',
      browser ? t0 + between(r, 8, 40) : t0,
      route.method,
      route.route,
    );
    if (browser)
      setAttr(gw, 'client.address', `203.0.113.${fnv(traceId, 19) % 250}`);
    const done = behind(c, shape, gw, gw.start + between(r, 0.2, 0.9), o);
    const roll = fnv(traceId, 211) % 1000;
    const flaky =
      done.status >= 400
        ? 0
        : flaky503 && (shape === 'search' || shape === 'product') && roll < 500
          ? 503
          : roll < 30
            ? [500, 500, 503, 502, 504][fnv(traceId, 213) % 5]
            : 0;
    if (flaky) {
      done.status = flaky;
      const backend = c.spans.find(
        (s) => s.parentId === gw.spanId && s.kind === 'server',
      );
      const [type, message] = WAY_TO_FAIL[flaky];
      if (backend) {
        setAttr(backend, 'http.response.status_code', flaky);
        fail(backend, type, message);
      }
    }
    setAttr(gw, 'http.response.status_code', done.status);
    close(gw, done.at + between(r, 0.2, 1.2));
    if (done.status >= 500)
      fail(gw, 'UpstreamError', `upstream answered ${done.status}`);
    if (browser) {
      setAttr(browser, 'http.response.status_code', done.status);
      close(browser, end(gw) + between(r, 6, 30));
      if (done.status >= 500)
        fail(
          browser,
          'HTTPError',
          `${route.method} ${route.route} answered ${done.status}`,
        );
    }
  } else if (shape === 'webhook') {
    const api = newSpan(
      c,
      null,
      'payments-worker',
      'POST /webhooks/stripe',
      'server',
      t0,
      {
        'http.request.method': 'POST',
        'http.route': '/webhooks/stripe',
        'http.response.status_code': 200,
      },
    );
    let t = t0 + 0.4;
    t =
      end(
        db(
          c,
          api,
          'payments-worker',
          t,
          'postgresql',
          'UPDATE',
          'payments.payments',
          between(r, 3, 12),
          'UPDATE payments SET status = $1 WHERE intent_id = $2',
        ),
      ) + 0.2;
    if (r() < 0.03) {
      const refund = external(
        c,
        api,
        'payments-worker',
        t,
        'stripe',
        'api.stripe.com',
        'POST',
        '/v1/refunds',
        between(r, 200, 600),
        402,
      );
      fail(refund, 'ProviderError', 'Refund failed: provider returned 402');
      setAttr(api, 'http.response.status_code', 502);
      close(api, end(refund) + 0.8);
      fail(api, 'ProviderError', 'Refund failed: provider returned 402');
    } else {
      const pub = newSpan(
        c,
        api,
        'payments-worker',
        'payment.captured publish',
        'producer',
        t,
        {
          'messaging.system': 'kafka',
          'messaging.destination.name': 'payment.captured',
          'messaging.operation.type': 'publish',
        },
        'kafka',
      );
      close(pub, t + between(r, 0.8, 2.5));
      close(api, end(pub) + between(r, 0.3, 1.2));
    }
  } else if (shape === 'index') {
    const job = newSpan(
      c,
      null,
      'search-indexer',
      'catalog.updated process',
      'consumer',
      t0,
      {
        'messaging.system': 'kafka',
        'messaging.destination.name': 'catalog.updated',
        'messaging.operation.type': 'process',
        'messaging.batch.message_count': 10 + Math.floor(r() * 400),
      },
    );
    const bulk = db(
      c,
      job,
      'search-indexer',
      t0 + 0.6,
      'elasticsearch',
      'POST',
      '/_bulk',
      o.lag ? between(r, 1400, 5200) : between(r, 30, 210),
    );
    close(job, end(bulk) + between(r, 1, 4));
  } else {
    const mail = newSpan(
      c,
      null,
      'notifications',
      'order.created process',
      'consumer',
      t0,
      {
        'messaging.system': 'kafka',
        'messaging.destination.name': 'order.created',
        'messaging.operation.type': 'process',
      },
    );
    // one in five lost its producer: the parent never arrived
    if (fnv(traceId, 31) % 5 === 0)
      mail.parentId = hex8(fnv(traceId, 23)) + hex8(fnv(traceId, 29));
    const send = external(
      c,
      mail,
      'notifications',
      t0 + 1,
      'sendgrid',
      'api.sendgrid.com',
      'POST',
      '/v3/mail/send',
      between(r, 60, 200),
      202,
    );
    close(mail, end(send) + between(r, 0.5, 2));
  }
  for (const s of c.spans) {
    if (s.status !== 'error') {
      const code = Number(s.attrs['http.response.status_code']);
      s.status =
        s.attrs['http.response.status_code'] != null && code < 400
          ? 'ok'
          : 'unset';
    }
    captureHttp(s);
  }
  const t = assembleTrace(traceId, c.spans)!;
  if (o.session) t.sessionAt = Math.round(60 + (fnv(traceId, 71) % 900));
  return t;
}

const SHAPES: readonly [Shape, number][] = [
  ['product', 34],
  ['search', 12],
  ['orders', 12],
  ['checkout', 14],
  ['login', 9],
  ['webhook', 6],
  ['index', 7],
  ['email', 6],
];
const pickShape = (roll: number): Shape => {
  const total = SHAPES.reduce((n, [, w]) => n + w, 0);
  let x = roll * total;
  for (const [s, w] of SHAPES) {
    x -= w;
    if (x <= 0) return s;
  }
  return 'product';
};

/** the clock the stories are told against, settled once per load */
export const MOCK_EPOCH = Math.floor(Date.now() / MIN) * MIN;

const minuteCache = new Map<number, Trace[]>();

/** the traces that started in one minute (epoch minute index) */
export function tracesOfMinute(m: number): Trace[] {
  const held = minuteCache.get(m);
  if (held) return held;
  const ago = MOCK_EPOCH / MIN - m;
  // a busy day, then a trickle (the older data was sampled harder)
  const n =
    ago > 24 * 60 ? (m % 15 === 0 ? 1 : 0) : 3 + (fnv(String(m), 5) % 5);
  const out: Trace[] = [];
  for (let i = 0; i < n; i++) {
    const key = `${m}:${i}`;
    const traceId =
      hex8(fnv(key, 1)) +
      hex8(fnv(key, 2)) +
      hex8(fnv(key, 3)) +
      hex8(fnv(key, 4));
    const t0 = m * MIN + (fnv(key, 7) % MIN);
    const roll = (fnv(key, 9) % 10_000) / 10_000;
    const shape = pickShape(roll);
    const o: Opts = {
      lag: ago >= 50 && ago <= 70,
      timeout: shape === 'checkout' && ago >= 19 && ago <= 23,
    };
    if (ROUTE[shape] && fnv(key, 11) % 100 < 62)
      o.session = {
        id: `74${String(fnv(key, 13)).padStart(10, '0')}${String(fnv(key, 14) % 10_000_000).padStart(7, '0')}`,
        userId: `user_${hex8(fnv(key, 15)).slice(0, 6)}`,
      };
    out.push(
      buildTrace(traceId, shape, t0, fnv(key, 101), o, ago >= 35 && ago <= 41),
    );
  }
  minuteCache.set(m, out);
  return out;
}

/** every trace that started in [from, to), newest first */
export function tracesBetween(from: number, to: number): Trace[] {
  const out: Trace[] = [];
  const last = Math.floor(Math.min(to, Date.now()) / MIN);
  const first = Math.floor(from / MIN);
  for (let m = last; m >= first; m--)
    for (const t of tracesOfMinute(m))
      if (t.start >= from && t.start < to) out.push(t);
  return out.sort((a, b) => b.start - a.start);
}

export const traceById = (id: string): Trace | null => {
  for (const list of minuteCache.values())
    for (const t of list) if (t.id === id) return t;
  return null;
};

/** what the trace's services wrote: a line per server span and per failure */
export function linesOfTrace(t: Trace): TraceLogLine[] {
  const out: TraceLogLine[] = [];
  for (const s of t.spans) {
    if (s.kind === 'server' || s.kind === 'consumer') {
      const code = s.attrs['http.response.status_code'];
      out.push({
        id: `${s.spanId}:in`,
        ts: s.start + 0.2,
        level: 'info',
        service: s.service,
        message:
          s.kind === 'server' ? `${s.name} received` : `${s.name} started`,
        spanId: s.spanId,
      });
      out.push({
        id: `${s.spanId}:out`,
        ts: s.start + s.duration,
        level:
          s.status === 'error'
            ? 'error'
            : Number(code) >= 400
              ? 'warn'
              : 'info',
        service: s.service,
        message: code
          ? `${s.name} answered ${code} in ${Math.round(s.duration)}ms`
          : `${s.name} done in ${Math.round(s.duration)}ms`,
        spanId: s.spanId,
      });
    }
    const exc = s.events.find((e) => e.name === 'exception');
    if (exc && s.kind !== 'server')
      out.push({
        id: `${s.spanId}:err`,
        ts: exc.ts,
        level: 'error',
        service: s.service,
        message: `${exc.attrs['exception.type']}: ${exc.attrs['exception.message']}`,
        spanId: s.spanId,
      });
    if (s.name.startsWith('retry'))
      out.push({
        id: `${s.spanId}:warn`,
        ts: s.start,
        level: 'warn',
        service: s.service,
        message: 'retrying payment capture (attempt 2 of 2)',
        spanId: s.spanId,
      });
  }
  return out.sort((a, b) => a.ts - b.ts);
}
