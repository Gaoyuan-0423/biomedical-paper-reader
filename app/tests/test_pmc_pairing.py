import sys
import unittest
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

APP = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(APP), str(APP / 'backend')]
from pmc_pairing import enable_pairing
from service_security import protect_service


class PmcPairingTest(unittest.TestCase):
    def setUp(self):
        app = FastAPI()
        enable_pairing(app)

        @app.post('/api/pmc-browser/analyze')
        def analyze():
            return {'ok': True}

        @app.get('/api/settings')
        def settings():
            return {}

        protect_service(app, 32123, 'local-owner')
        self.client = TestClient(app, base_url='http://127.0.0.1:32123')
        self.settings = {'X-BioReader-Client': 'settings'}
        self.origin = {'Origin': 'chrome-extension://' + 'a' * 32}
        self.pair = '/api/pmc-browser/pair'
        self.route = '/api/pmc-browser/analyze'

    def tearDown(self):
        self.client.close()

    def test_desktop_session_issues_code_shared_by_browsers_until_revoked(self):
        self.assertEqual(self.client.post(self.pair, headers=self.settings).status_code, 403)
        self.client.get('/?desktop_token=local-owner')
        self.assertEqual(self.client.post(self.pair).status_code, 403)
        self.assertEqual(self.client.post(self.pair, headers={**self.settings, **self.origin}).status_code, 403)
        issued = self.client.post(self.pair, headers=self.settings)
        self.assertEqual(issued.headers['Cache-Control'], 'no-store')
        code = issued.json()['code']
        self.assertRegex(code, r'^BR1:32123:[a-f0-9]{64}$')
        self.assertEqual(code, self.client.post(self.pair, headers=self.settings).json()['code'])
        bearer = {'Authorization': 'Bearer ' + code.split(':')[-1]}
        for ext_id in ('a' * 32, 'f' * 32):
            with self.subTest(ext_id=ext_id):
                origin = 'chrome-extension://' + ext_id
                response = self.client.post(self.route, headers={**bearer, 'Origin': origin})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.headers['Access-Control-Allow-Origin'], origin)
        self.assertEqual(self.client.get('/api/settings', headers={**bearer, **self.origin}).status_code, 403)
        for extra in ({'Origin': 'https://pmc.ncbi.nlm.nih.gov'}, {'Host': 'other.example:32123'}):
            self.assertEqual(self.client.post(self.route, headers={**self.origin, **bearer, **extra}).status_code, 403)
        self.assertEqual(self.client.delete(self.pair, headers=self.settings).status_code, 204)
        self.assertEqual(self.client.post(self.route, headers={**bearer, **self.origin}).status_code, 403)
        self.assertNotEqual(code, self.client.post(self.pair, headers=self.settings).json()['code'])

    def test_preflight_and_unpaired_browser(self):
        response = self.client.options(self.route, headers=self.origin)
        self.assertEqual(response.status_code, 204)
        self.assertEqual(response.headers['Access-Control-Allow-Methods'], 'POST')
        self.assertEqual(self.client.post(self.route, headers=self.origin).status_code, 403)
        self.assertEqual(self.client.options('/api/settings', headers=self.origin).status_code, 403)


if __name__ == '__main__':
    unittest.main()
