"""Tests for the shared grocery_routes blueprint (registered by both servers).

The Kroger client is stubbed so no network calls happen.
"""

import io
import os
from unittest.mock import patch

import pytest
from flask import Flask

import grocery_routes
import rate_limit
from grocery_organizer.src.core import processor
from grocery_organizer.src.core.models import FullProduct
from grocery_routes import grocery_bp


class StubKrogerAPI:
    """Deterministic stand-in for KrogerAPI."""

    def __init__(self, store_id=''):
        self.store_id = store_id

    def get_auth_token(self):
        return 'stub-token'

    def find_product(self, product_name):
        aisles = {'milk': -1, 'rice': 5}
        if product_name == 'milk':
            return FullProduct('milk', 'Whole Milk', 'Dairy', -1)
        if product_name in aisles:
            return FullProduct(product_name, product_name, 'Grocery', aisles[product_name])
        return FullProduct(product_name, f'{product_name} (not found in store)', 'Not Found', -1)

    def find_stores_by_zip(self, zip_code):
        return [{'id': '1', 'name': 'Stub Store', 'address': '1 Main St', 'distance': 2.5}]

    @classmethod
    def category_catalog(cls):
        return [{'name': 'Produce', 'rank': 0}, {'name': 'Snacks', 'rank': 50}]

    def find_item_details(self, product_name):
        if product_name == 'rice':
            return [
                {
                    'name': 'Long Grain Rice',
                    'brand': 'Kroger',
                    'size': '2 lb',
                    'category': 'Grocery',
                    'image': 'https://example.com/rice.jpg',
                    'location': {'aisle': '5', 'side': 'L', 'shelf': 3, 'bay': 12, 'description': 'Aisle 5'},
                },
            ]
        return []


@pytest.fixture
def client():
    app = Flask(__name__)
    app.register_blueprint(grocery_bp)
    # Rate-limit state is module-global; isolate it per test
    rate_limit._rate_hits.clear()
    # Both the routes and the processor import KrogerAPI by name
    with patch.object(grocery_routes, 'KrogerAPI', StubKrogerAPI), \
         patch.object(processor, 'KrogerAPI', StubKrogerAPI):
        with app.test_client() as test_client:
            yield test_client


class TestProcessGroceryList:
    def test_returns_organized_markdown(self, client):
        response = client.post('/api/process-grocery-list', data={
            'file': (io.BytesIO(b'milk\nrice'), 'list.txt'),
            'output_format': 'aisle',
            'store_id': '01400943',
            'store': '4500S Smiths',
        })
        assert response.status_code == 200
        body = response.get_data(as_text=True)
        assert '## Dairy\n- milk' in body
        assert '## Aisle 5\n- rice' in body

    def test_no_store_falls_back_to_categories(self, client):
        """Aisle numbers belong to a store, so a request that picks none must
        never come back labelled with the default search store's aisles."""
        response = client.post('/api/process-grocery-list', data={
            'file': (io.BytesIO(b'milk\nrice'), 'list.txt'),
            'output_format': 'aisle',
        })
        assert response.status_code == 200
        body = response.get_data(as_text=True)
        assert 'Aisle' not in body
        assert '## Dairy\n- milk' in body

    def test_missing_file_is_400(self, client):
        response = client.post('/api/process-grocery-list', data={})
        assert response.status_code == 400
        assert 'error' in response.get_json()

    def test_too_many_items_is_400(self, client):
        items = '\n'.join(f'item {i}' for i in range(grocery_routes.MAX_ITEMS_PER_REQUEST + 1))
        response = client.post('/api/process-grocery-list', data={
            'file': (io.BytesIO(items.encode()), 'list.txt'),
        })
        assert response.status_code == 400
        assert 'limited' in response.get_json()['error']

    def test_oversized_file_is_413(self, client):
        blob = b'x' * (grocery_routes.MAX_UPLOAD_BYTES + 1)
        response = client.post('/api/process-grocery-list', data={
            'file': (io.BytesIO(blob), 'list.txt'),
        })
        assert response.status_code == 413

    def test_non_utf8_file_is_400(self, client):
        response = client.post('/api/process-grocery-list', data={
            'file': (io.BytesIO(b'\xff\xfe milk'), 'list.txt'),
        })
        assert response.status_code == 400
        assert 'UTF-8' in response.get_json()['error']


class TestRateLimit:
    def test_over_limit_is_429(self, client):
        with patch.object(rate_limit, 'RATE_LIMIT_MAX_REQUESTS', 3):
            for _ in range(3):
                assert client.post('/api/find-item-aisle', json={'item': 'rice'}).status_code == 200
            response = client.post('/api/find-item-aisle', json={'item': 'rice'})
        assert response.status_code == 429
        assert 'error' in response.get_json()

    def test_limit_spans_default_bucket_endpoints(self, client):
        # One shared per-IP window covers the Products-backed routes
        with patch.object(rate_limit, 'RATE_LIMIT_MAX_REQUESTS', 2):
            assert client.post('/api/find-item-aisle', json={'item': 'rice'}).status_code == 200
            assert client.post('/api/item-details', json={'item': 'rice'}).status_code == 200
            response = client.post('/api/find-item-aisle', json={'item': 'rice'})
        assert response.status_code == 429

    def test_store_search_has_smaller_separate_budget(self, client):
        # The Locations-backed endpoint gets 10/minute in its own bucket, so
        # store searches and product lookups can't starve each other
        for _ in range(10):
            assert client.post('/api/find-stores', json={'zipCode': '84102'}).status_code == 200
        assert client.post('/api/find-stores', json={'zipCode': '84102'}).status_code == 429
        assert client.post('/api/find-item-aisle', json={'item': 'rice'}).status_code == 200

    def test_spoofed_forwarded_for_shares_bucket(self, client):
        # Only the proxy-appended (last) X-Forwarded-For entry counts, so
        # forging earlier entries can't rotate rate-limit buckets
        with patch.object(rate_limit, 'RATE_LIMIT_MAX_REQUESTS', 1):
            first = client.post('/api/find-item-aisle', json={'item': 'rice'},
                                headers={'X-Forwarded-For': '1.1.1.1, 9.9.9.9'})
            second = client.post('/api/find-item-aisle', json={'item': 'rice'},
                                 headers={'X-Forwarded-For': '2.2.2.2, 9.9.9.9'})
        assert first.status_code == 200
        assert second.status_code == 429

    def test_blank_forwarded_for_falls_back_to_remote_addr(self, client):
        # A header whose last entry is blank must not get its own bucket
        with patch.object(rate_limit, 'RATE_LIMIT_MAX_REQUESTS', 1):
            first = client.post('/api/find-item-aisle', json={'item': 'rice'},
                                headers={'X-Forwarded-For': ' , '})
            second = client.post('/api/find-item-aisle', json={'item': 'rice'})
        assert first.status_code == 200
        assert second.status_code == 429

    def test_idle_ip_buckets_are_swept(self, client):
        # Rotating client addresses must not grow the table without bound
        with patch.object(rate_limit, '_SWEEP_THRESHOLD', 5):
            for i in range(10):
                client.post('/api/find-item-aisle', json={'item': 'rice'},
                            headers={'X-Forwarded-For': f'10.0.0.{i}'})
            with patch.object(rate_limit, 'RATE_LIMIT_WINDOW_SECONDS', -1):
                client.post('/api/find-item-aisle', json={'item': 'rice'})
        assert len(rate_limit._rate_hits) <= 2


def test_server_error_hides_exception_details():
    app = Flask(__name__)
    with app.test_request_context():
        response, status = grocery_routes._server_error(
            'finding stores', ValueError('/internal/path leaked')
        )
    assert status == 500
    assert 'leaked' not in response.get_json()['error']


class TestFindStores:
    def test_returns_stores_for_zip(self, client):
        response = client.post('/api/find-stores', json={'zipCode': '84102'})
        assert response.status_code == 200
        stores = response.get_json()['stores']
        assert len(stores) == 1
        assert stores[0]['name'] == 'Stub Store'

    def test_missing_zip_is_400(self, client):
        response = client.post('/api/find-stores', json={})
        assert response.status_code == 400

    def test_malformed_json_is_400(self, client):
        response = client.post('/api/find-stores', data='{not json',
                               content_type='application/json')
        assert response.status_code == 400

    def test_wrong_content_type_is_400(self, client):
        response = client.post('/api/find-stores', data='zipCode=84102',
                               content_type='text/plain')
        assert response.status_code == 400


class TestFindItemAisle:
    def test_aisle_number_formatted(self, client):
        response = client.post('/api/find-item-aisle',
                               json={'item': 'rice', 'store_id': '01400943'})
        assert response.status_code == 200
        assert response.get_json()['aisle'] == 'Aisle 5'

    def test_no_store_reports_the_category_instead_of_an_aisle(self, client):
        response = client.post('/api/find-item-aisle', json={'item': 'rice'})
        body = response.get_json()
        assert body['aisle'] == 'Grocery'
        assert body['aisle_number'] == -1

    def test_category_fallback(self, client):
        response = client.post('/api/find-item-aisle',
                               json={'item': 'milk', 'store_id': '01400943'})
        assert response.get_json()['aisle'] == 'Dairy'

    def test_not_found_message(self, client):
        response = client.post('/api/find-item-aisle', json={'item': 'unobtainium'})
        assert response.get_json()['aisle'] == 'Not found in store'

    def test_blank_item_is_400(self, client):
        response = client.post('/api/find-item-aisle', json={'item': '   '})
        assert response.status_code == 400

    def test_non_string_item_is_400(self, client):
        response = client.post('/api/find-item-aisle', json={'item': 123})
        assert response.status_code == 400


class TestItemDetails:
    def test_returns_details(self, client):
        response = client.post('/api/item-details',
                               json={'item': 'rice', 'store_id': '01400943'})
        assert response.status_code == 200
        data = response.get_json()
        assert 'results' in data
        first = data['results'][0]
        assert first['name'] == 'Long Grain Rice'
        assert first['image'] == 'https://example.com/rice.jpg'
        assert first['location']['aisle'] == '5'

    def test_no_store_keeps_the_product_but_drops_its_location(self, client):
        response = client.post('/api/item-details', json={'item': 'rice'})
        assert response.status_code == 200
        first = response.get_json()['results'][0]
        assert first['name'] == 'Long Grain Rice'
        assert first['location'] is None

    def test_not_found_is_404(self, client):
        response = client.post('/api/item-details', json={'item': 'unobtainium'})
        assert response.status_code == 404

    def test_blank_item_is_400(self, client):
        response = client.post('/api/item-details', json={'item': '   '})
        assert response.status_code == 400


class TestPhotoToList:
    """The Claude call itself is stubbed; these cover the route's contract."""

    def _post_photo(self, client, data=b'fake-jpeg-bytes', mimetype='image/jpeg'):
        return client.post('/api/photo-to-list', data={
            'photo': (io.BytesIO(data), 'list.jpg', mimetype),
        })

    def test_unconfigured_is_503(self, client):
        env = {k: v for k, v in os.environ.items() if k != 'ANTHROPIC_API_KEY'}
        with patch.dict(os.environ, env, clear=True):
            response = self._post_photo(client)
        assert response.status_code == 503
        assert 'not configured' in response.get_json()['error']

    def test_returns_extracted_items(self, client):
        with patch.dict(os.environ, {'ANTHROPIC_API_KEY': 'test-key'}), \
             patch.object(grocery_routes, '_extract_items_from_photo',
                          return_value=['milk', '2 lb chicken']) as extract:
            response = self._post_photo(client)
        assert response.status_code == 200
        assert response.get_json() == {'items': ['milk', '2 lb chicken']}
        extract.assert_called_once_with(b'fake-jpeg-bytes', 'image/jpeg')

    def test_items_capped_at_request_limit(self, client):
        too_many = [f'item {i}' for i in range(grocery_routes.MAX_ITEMS_PER_REQUEST + 5)]
        with patch.dict(os.environ, {'ANTHROPIC_API_KEY': 'test-key'}), \
             patch.object(grocery_routes, '_extract_items_from_photo', return_value=too_many):
            response = self._post_photo(client)
        assert len(response.get_json()['items']) == grocery_routes.MAX_ITEMS_PER_REQUEST

    def test_missing_photo_is_400(self, client):
        with patch.dict(os.environ, {'ANTHROPIC_API_KEY': 'test-key'}):
            response = client.post('/api/photo-to-list', data={})
        assert response.status_code == 400

    def test_wrong_media_type_is_400(self, client):
        with patch.dict(os.environ, {'ANTHROPIC_API_KEY': 'test-key'}):
            response = self._post_photo(client, mimetype='application/pdf')
        assert response.status_code == 400

    def test_empty_photo_is_400(self, client):
        with patch.dict(os.environ, {'ANTHROPIC_API_KEY': 'test-key'}):
            response = self._post_photo(client, data=b'')
        assert response.status_code == 400

    def test_oversized_photo_is_413(self, client):
        blob = b'x' * (grocery_routes.PHOTO_MAX_UPLOAD_BYTES + 1)
        with patch.dict(os.environ, {'ANTHROPIC_API_KEY': 'test-key'}):
            response = self._post_photo(client, data=blob)
        assert response.status_code == 413

    def test_out_of_credits_is_clean_503(self, client):
        with patch.dict(os.environ, {'ANTHROPIC_API_KEY': 'test-key'}), \
             patch.object(grocery_routes, '_extract_items_from_photo',
                           side_effect=grocery_routes._PhotoCaptureUnavailable('out of credits')):
            response = self._post_photo(client)
        assert response.status_code == 503
        assert 'not configured' in response.get_json()['error']

    def test_billing_error_from_anthropic_becomes_unavailable(self):
        """A real Anthropic 'insufficient credits' response should be
        translated to _PhotoCaptureUnavailable, not bubble up as a 500."""
        import httpx
        import anthropic

        req = httpx.Request('POST', 'https://api.anthropic.com/v1/messages')
        resp = httpx.Response(400, request=req, json={
            'error': {
                'type': 'billing_error',
                'message': 'Your credit balance is too low to access the Claude API.',
            },
        })
        billing_error = anthropic.BadRequestError('boom', response=resp, body=resp.json())

        with patch.dict(os.environ, {'ANTHROPIC_API_KEY': 'test-key'}), \
             patch('anthropic.Anthropic') as mock_client:
            mock_client.return_value.messages.create.side_effect = billing_error
            with pytest.raises(grocery_routes._PhotoCaptureUnavailable):
                grocery_routes._extract_items_from_photo(b'fake-jpeg-bytes', 'image/jpeg')


class TestChat:
    """The Claude call itself is stubbed; these cover the route's contract."""

    def _post_chat(self, client, **body):
        body.setdefault('message', 'do I need wheat flour?')
        return client.post('/api/chat', json=body)

    def test_unconfigured_is_503(self, client):
        env = {k: v for k, v in os.environ.items() if k != 'ANTHROPIC_API_KEY'}
        with patch.dict(os.environ, env, clear=True):
            response = self._post_chat(client)
        assert response.status_code == 503
        assert 'not configured' in response.get_json()['error']

    def test_returns_reply(self, client):
        with patch.dict(os.environ, {'ANTHROPIC_API_KEY': 'test-key'}), \
             patch.object(grocery_routes, '_ask_chat_assistant', return_value='Yes, buy flour.') as ask:
            response = self._post_chat(client, context='Current list: eggs, milk.')
        assert response.status_code == 200
        assert response.get_json() == {'reply': 'Yes, buy flour.'}
        ask.assert_called_once_with('do I need wheat flour?', [], 'Current list: eggs, milk.')

    def test_passes_through_valid_history_only(self, client):
        history = [
            {'role': 'user', 'content': 'hi'},
            {'role': 'assistant', 'content': 'hello'},
            {'role': 'system', 'content': 'ignored: bad role'},
            {'not': 'a turn'},
            {'role': 'user', 'content': '   '},
        ]
        with patch.dict(os.environ, {'ANTHROPIC_API_KEY': 'test-key'}), \
             patch.object(grocery_routes, '_ask_chat_assistant', return_value='ok') as ask:
            response = self._post_chat(client, history=history)
        assert response.status_code == 200
        ask.assert_called_once_with(
            'do I need wheat flour?',
            [{'role': 'user', 'content': 'hi'}, {'role': 'assistant', 'content': 'hello'}],
            '',
        )

    def test_missing_message_is_400(self, client):
        with patch.dict(os.environ, {'ANTHROPIC_API_KEY': 'test-key'}):
            response = client.post('/api/chat', json={})
        assert response.status_code == 400

    def test_blank_message_is_400(self, client):
        with patch.dict(os.environ, {'ANTHROPIC_API_KEY': 'test-key'}):
            response = self._post_chat(client, message='   ')
        assert response.status_code == 400

    def test_out_of_credits_is_clean_503(self, client):
        with patch.dict(os.environ, {'ANTHROPIC_API_KEY': 'test-key'}), \
             patch.object(grocery_routes, '_ask_chat_assistant',
                           side_effect=grocery_routes._ChatUnavailable('out of credits')):
            response = self._post_chat(client)
        assert response.status_code == 503
        assert 'not configured' in response.get_json()['error']

    def test_billing_error_from_anthropic_becomes_unavailable(self):
        """A real Anthropic 'insufficient credits' response should be
        translated to _ChatUnavailable, not bubble up as a 500."""
        import httpx
        import anthropic

        req = httpx.Request('POST', 'https://api.anthropic.com/v1/messages')
        resp = httpx.Response(400, request=req, json={
            'error': {
                'type': 'billing_error',
                'message': 'Your credit balance is too low to access the Claude API.',
            },
        })
        billing_error = anthropic.BadRequestError('boom', response=resp, body=resp.json())

        with patch.dict(os.environ, {'ANTHROPIC_API_KEY': 'test-key'}), \
             patch('anthropic.Anthropic') as mock_client:
            mock_client.return_value.messages.create.side_effect = billing_error
            with pytest.raises(grocery_routes._ChatUnavailable):
                grocery_routes._ask_chat_assistant('hi', [], '')

    def test_refusal_returns_friendly_message(self):
        with patch.dict(os.environ, {'ANTHROPIC_API_KEY': 'test-key'}), \
             patch('anthropic.Anthropic') as mock_client:
            mock_client.return_value.messages.create.return_value = type(
                'Resp', (), {'stop_reason': 'refusal', 'content': []},
            )()
            reply = grocery_routes._ask_chat_assistant('hi', [], '')
        assert "can't help" in reply.lower()


def test_health(client):
    response = client.get('/api/health')
    assert response.status_code == 200
    assert response.get_json() == {'status': 'healthy'}


def test_categories_endpoint(client):
    response = client.get('/api/categories')
    assert response.status_code == 200
    body = response.get_json()
    assert 'categories' in body
    assert {'name': 'Produce', 'rank': 0} in body['categories']


class TestCategoryCatalog:
    """Unit tests for the real KrogerAPI catalog (no network — classmethods)."""

    def test_seed_has_common_categories(self):
        from grocery_organizer.src.store_api.kroger import KrogerAPI
        names = [c['name'] for c in KrogerAPI.category_catalog()]
        assert 'Spices & Seasonings' in names
        assert 'Produce' in names and 'Dairy' in names

    def test_food_safe_order_fresh_before_cold(self):
        from grocery_organizer.src.store_api.kroger import KrogerAPI
        names = [c['name'] for c in KrogerAPI.category_catalog()]
        assert names.index('Produce') < names.index('Dairy')
        assert names.index('Produce') < names.index('Frozen')

    def test_harvest_adds_new_category(self):
        from grocery_organizer.src.store_api.kroger import KrogerAPI
        snapshot = set(KrogerAPI._harvested_categories)
        try:
            KrogerAPI._harvest_category('Sushi Bar')
            names = [c['name'] for c in KrogerAPI.category_catalog()]
            assert 'Sushi Bar' in names
            # 'Not Found' is never harvested
            KrogerAPI._harvest_category('Not Found')
            assert 'Not Found' not in [c['name'] for c in KrogerAPI.category_catalog()]
        finally:
            KrogerAPI._harvested_categories = snapshot
