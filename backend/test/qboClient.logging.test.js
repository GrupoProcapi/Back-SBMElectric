const { expect } = require('chai');

const qboClient = require('../src/services/qboClient');
const database = require('../src/database');

// Sin DB ni red: se reemplaza el runner de knex (fila de token) y makeApiCall del cliente OAuth.
describe('qboClient - request() logging', () => {
  const originalLog = console.log;
  const originalError = console.error;
  const originalMakeApiCall = qboClient.getOAuthClient().makeApiCall;
  const originalWrites = process.env.QBO_WRITES_ENABLED;
  let lines;

  beforeEach(() => {
    lines = [];
    process.env.QBO_WRITES_ENABLED = 'true';
    database.client.runner = () => ({
      run: async () => ({
        realm_id: 'realm-1',
        access_token: 'fake-access',
        refresh_token: 'fake-refresh',
        token_expiry: new Date(Date.now() + 3600 * 1000)
      })
    });
    console.log = console.error = (...args) => lines.push(args.join(' '));
  });

  afterEach(() => {
    console.log = originalLog;
    console.error = originalError;
    delete database.client.runner;
    qboClient.getOAuthClient().makeApiCall = originalMakeApiCall;
    if (originalWrites === undefined) delete process.env.QBO_WRITES_ENABLED;
    else process.env.QBO_WRITES_ENABLED = originalWrites;
  });

  it('logs a single line with id, method, path without querystring and status', async () => {
    const json = { QueryResponse: { Customer: [{ DisplayName: 'Private Customer' }] } };
    qboClient.getOAuthClient().makeApiCall = async () => ({ status: 200, json });

    const result = await qboClient.request('GET', '/query?query=SELECT%20Secret', null, { requestId: 'req-1' });

    expect(result).to.equal(json);
    expect(lines).to.deep.equal(['QBO API Call [req-1]: GET /query status=200']);
  });

  it('never logs the request body or the response', async () => {
    qboClient.getOAuthClient().makeApiCall = async () => ({ status: 200, json: { Invoice: { Id: 'private-id' } } });

    await qboClient.request('POST', '/invoice?requestid=sbm-inv-1', { CustomerMemo: 'private-memo' }, { requestId: 'req-2' });

    expect(lines).to.deep.equal(['QBO API Call [req-2]: POST /invoice status=200']);
  });

  it('logs "-" when the error has no code', async () => {
    qboClient.getOAuthClient().makeApiCall = async () => { throw new Error('boom'); };

    await qboClient.request('GET', '/query', null, { requestId: 'req-4' }).catch(() => {});

    expect(lines).to.deep.equal(['QBO API Call [req-4]: GET /query status=failed code=- intuit_tid=- error="boom"']);
  });

  it('logs code, intuit_tid and detail when the call fails, and rethrows the same error', async () => {
    const failure = Object.assign(new Error('Duplicate Document Number'), {
      code: '6140',
      description: 'DocNumber=10 is assigned to TxnId=5',
      intuitTid: 'tid-1'
    });
    qboClient.getOAuthClient().makeApiCall = async () => { throw failure; };

    let thrown;
    await qboClient.request('POST', '/invoice', {}, { requestId: 'req-3' }).catch((error) => { thrown = error; });

    expect(thrown).to.equal(failure);
    expect(lines).to.deep.equal([
      'QBO API Call [req-3]: POST /invoice status=failed code=6140 intuit_tid=tid-1 ' +
        'error="Duplicate Document Number: DocNumber=10 is assigned to TxnId=5"'
    ]);
  });
});
