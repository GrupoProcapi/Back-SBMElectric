const fs = require('fs');
const path = require('path');
const chai = require('chai');
const chaiHttp = require('chai-http');
const expect = chai.expect;

const app = require('../src/server');
const config = require('../src/config');
const database = require('../src/database');

chai.use(chaiHttp);

const PAYLOAD = 'x" OR "1"="1';
const PASSWORD = 'Abcdef1!';

// `database.raw` es heredada del prototipo de knex, ver test/measurements.test.js
const stubRaw = (fn) => {
  Object.defineProperty(database, 'raw', { value: fn, writable: true, configurable: true, enumerable: false });
};

describe('SQL injection: database.raw queries must use bindings', () => {
  let originalRaw;
  let calls;
  let rows;

  beforeEach(() => {
    originalRaw = database.raw;
    calls = [];
    rows = [{ id: 1 }];
    stubRaw((sql, bindings) => {
      calls.push({ sql, bindings });
      return Promise.resolve([rows]);
    });
  });

  afterEach(() => stubRaw(originalRaw));

  const send = (method, url, body) => chai.request(app)[method](url).set('api-key', config.apiKey).send(body);

  it('POST /api/login sends username and encoded password as bindings', async () => {
    rows = [{ id: 1, username: 'admin', role: 'ADMINISTRADOR' }];
    const res = await chai.request(app).post('/api/login').send({ username: PAYLOAD, password: PASSWORD });

    expect(res).to.have.status(200);
    expect(res.body).to.deep.equal({ message: rows[0] });
    expect(calls[0].sql).to.not.include(PAYLOAD);
    expect(calls[0].bindings).to.deep.equal([PAYLOAD, btoa(PASSWORD)]);
  });

  it('POST /api/login keeps the 404 contract for wrong credentials', async () => {
    rows = [];
    const res = await chai.request(app).post('/api/login').send({ username: 'nobody', password: PASSWORD });

    expect(res).to.have.status(404);
    expect(res.body).to.deep.equal({ message: 'Wrong username or password' });
  });

  it('GET /api/measurements binds every query param, in order', async () => {
    const res = await send('get', '/api/measurements').query({
      from: '2026-01-01', to: '2026-01-31', measurer_id: '0 OR 1=1', customer_name: PAYLOAD
    });

    expect(res).to.have.status(200);
    expect(calls[0].sql).to.not.include(PAYLOAD).and.not.include('OR 1=1').and.not.include('2026-01');
    expect(calls[0].bindings).to.deep.equal(['2026-01-01', '2026-01-31', '0 OR 1=1', PAYLOAD]);
  });

  it('GET /api/measurements stringifies object params instead of letting mysql2 expand them', async () => {
    await chai.request(app).get('/api/measurements?customer_name[sbmqb_customer_name]=1').set('api-key', config.apiKey);

    expect(calls[0].bindings).to.deep.equal(['[object Object]']);
  });

  it('GET /api/measurements/total stringifies object params so they cannot bypass the filter', async () => {
    rows = [];
    await send('get', '/api/measurements/total?from=2026-01-01&to=2026-01-31&measurer_code[measurer_code]=1&customer_name[sbmqb_customer_name]=1');

    expect(calls[0].bindings.slice(4)).to.deep.equal(['[object Object]', '[object Object]']);
  });

  const userBody = { username: PAYLOAD, password: PASSWORD, role: 'OPERADOR' };
  const measurerBody = { pedestal: PAYLOAD, pedestal_id: 'P-1', measurer_code: 'M"1' };
  const writeCases = [
    ['post', '/api/users', userBody, [PAYLOAD, btoa(PASSWORD), 'OPERADOR']],
    ['put', '/api/users/7', userBody, [PAYLOAD, btoa(PASSWORD), 'OPERADOR', '7']],
    ['post', '/api/measurers', measurerBody, [PAYLOAD, 'P-1', 'M"1']],
    ['put', '/api/measurers/7', measurerBody, [PAYLOAD, 'P-1', 'M"1', '7']],
    ['put', '/api/invoices/7', { status: PAYLOAD, sbmqb_service: 'svc "a"' }, [PAYLOAD, 'svc "a"', '7']],
    ['delete', '/api/users/7', undefined, ['7']],
    ['delete', '/api/measurers/7', undefined, ['7']],
    ['delete', '/api/measurements/7', undefined, ['7']]
  ];

  writeCases.forEach(([method, url, body, expected]) => {
    it(`${method.toUpperCase()} ${url} binds its input`, async () => {
      await send(method, url, body);

      const write = calls[calls.length - 1];
      expect(write.sql).to.not.include(PAYLOAD).and.not.include(btoa(PASSWORD)).and.not.include('7');
      expect(write.bindings).to.deep.equal(expected);
    });
  });

  [
    '/api/users/7',
    '/api/measurers/7',
    '/api/measurers/7/measurements',
    '/api/measurements/7',
    '/api/invoices/7',
    '/api/services/7'
  ].forEach((url) => {
    it(`GET ${url} binds the id`, async () => {
      await send('get', url);

      expect(calls[0].sql).to.not.include('7');
      expect(calls[0].bindings).to.deep.equal(['7']);
    });
  });

  it('GET /api/services/:id does not concatenate an unvalidated id', async () => {
    await send('get', `/api/services/${encodeURIComponent('1 OR 1=1')}`);

    expect(calls[0].sql).to.not.include('OR 1=1');
    expect(calls[0].bindings).to.deep.equal(['1 OR 1=1']);
  });

  ['/drop', '/schema'].forEach((url) => {
    it(`GET ${url} no longer exists`, async () => {
      const res = await send('get', url);

      expect(res).to.have.status(404);
      expect(calls).to.have.lengthOf(0);
    });
  });

  // Cubre también los SOAP servers, que hoy no se cargan (ver src/index.js).
  it('no source file interpolates values into a database.raw template', () => {
    const srcDir = path.join(__dirname, '../src');
    const offenders = fs.readdirSync(srcDir, { recursive: true })
      .filter((file) => file.endsWith('.js'))
      .flatMap((file) => {
        const source = fs.readFileSync(path.join(srcDir, file), 'utf8');
        const templates = source.match(/database\.raw\(\s*`[^`]*`/g) || [];
        // `${query}` es el WHERE armado en server.js solo con placeholders
        return templates.filter((sql) => sql.replace(/\$\{query\}/g, '').includes('${'));
      });

    expect(offenders).to.deep.equal([]);
  });
});
