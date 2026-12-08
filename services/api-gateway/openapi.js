// Hand-written OpenAPI 3.0 spec describing every route the gateway proxies
// through to the backend microservices. Served via swagger-ui-express at
// /api-docs (see server.js) so the whole demo API surface is browsable and
// callable from one place, without needing per-service Swagger instances.

const idParam = (name, example) => ({
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'integer', example },
  description: `${name} id`,
});

const listResponse = (ref) => ({
  description: 'OK',
  content: { 'application/json': { schema: { type: 'array', items: { $ref: `#/components/schemas/${ref}` } } } },
});

const itemResponse = (ref) => ({
  description: 'OK',
  content: { 'application/json': { schema: { $ref: `#/components/schemas/${ref}` } } },
});

const notFound = { description: 'Not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } };
const badRequest = { description: 'Bad request', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } };

const unauthorized = { description: 'Sign in required (no valid session cookie)', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } };
const secured = { security: [{ sessionCookie: [] }] };
const jsonBody = ref => ({ required: true, content: { 'application/json': { schema: { $ref: `#/components/schemas/${ref}` } } } });
const healthPath = (service) => ({
  get: {
    tags: ['health'],
    summary: `Health check for ${service}`,
    responses: { 200: { description: 'OK', content: { 'application/json': { schema: { $ref: '#/components/schemas/Health' } } } } },
  },
});

module.exports = {
  openapi: '3.0.3',
  info: {
    title: 'Microservices Demo API',
    version: '1.0.0',
    description:
      'Combined API surface for the devops-microservices-demo project. Every route below is proxied by the API Gateway to the matching backend microservice. Reads are public. Writes and per-user routes (marked with a lock) need a session: call POST /api/auth/login first; the HttpOnly "sid" cookie it sets is then sent automatically.',
  },
  servers: [{ url: '/', description: 'Via the API Gateway (or the frontend at :8090)' }],
  tags: [
    { name: 'health', description: 'Per-service health checks' },
    { name: 'users' }, { name: 'products' }, { name: 'orders' }, { name: 'cart' },
    { name: 'inventory' }, { name: 'payments' }, { name: 'notifications' }, { name: 'reviews' },
    { name: 'auth' }, { name: 'shipping' }, { name: 'search' }, { name: 'analytics' },
  ],
  paths: {
    '/api/health/user-service': healthPath('user-service'),
    '/api/health/product-service': healthPath('product-service'),
    '/api/health/order-service': healthPath('order-service'),
    '/api/health/cart-service': healthPath('cart-service'),
    '/api/health/inventory-service': healthPath('inventory-service'),
    '/api/health/payment-service': healthPath('payment-service'),
    '/api/health/notification-service': healthPath('notification-service'),
    '/api/health/review-service': healthPath('review-service'),
    '/api/health/auth-service': healthPath('auth-service'),
    '/api/health/shipping-service': healthPath('shipping-service'),
    '/api/health/search-service': healthPath('search-service'),
    '/api/health/analytics-service': healthPath('analytics-service'),

    '/api/users': {
      get: { tags: ['users'], summary: 'List users', responses: { 200: listResponse('User') } },
      post: {
        tags: ['users'], summary: 'Create a user', ...secured,
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/NewUser' } } } },
        responses: { 201: itemResponse('User'), 400: badRequest, 401: unauthorized },
      },
    },
    '/api/users/{id}': {
      get: { tags: ['users'], summary: 'Get a user by id', parameters: [idParam('user', 1)], responses: { 200: itemResponse('User'), 404: notFound } },
    },

    '/api/products': {
      get: {
        tags: ['products'], summary: 'List products (optionally filtered)',
        parameters: [
          { name: 'category', in: 'query', schema: { type: 'string', example: 'Audio' } },
          { name: 'q', in: 'query', schema: { type: 'string', example: 'usb' }, description: 'matches name or description' },
        ],
        responses: { 200: listResponse('Product') },
      },
    },
    '/api/products/categories': {
      get: { tags: ['products'], summary: 'Categories with product counts', responses: { 200: { description: 'OK' } } },
    },
    '/api/products/{id}': {
      get: { tags: ['products'], summary: 'Get a product by id', parameters: [idParam('product', 1)], responses: { 200: itemResponse('Product'), 404: notFound } },
    },

    '/api/orders': {
      get: { tags: ['orders'], summary: 'List orders', responses: { 200: listResponse('Order') } },
      post: {
        tags: ['orders'], summary: 'Create a single-line order for the signed-in user', ...secured,
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/NewOrder' } } } },
        responses: { 201: itemResponse('Order'), 400: badRequest, 401: unauthorized },
      },
    },
    '/api/orders/mine': {
      get: { tags: ['orders'], summary: "The signed-in user's orders, newest first", ...secured, responses: { 200: listResponse('Order'), 401: unauthorized } },
    },
    '/api/orders/checkout': {
      post: {
        tags: ['orders'], summary: 'Check out the cart: reserve stock, charge the card, create orders, clear the cart', ...secured,
        description: 'Test-mode payment: no real money moves. Test cards: 4242 4242 4242 4242 (success), 4000 0000 0000 0002 (declined), 4000 0000 0000 9995 (insufficient funds). Use any future expiry, a 3-digit CVC (4 for Amex) and a name.',
        requestBody: jsonBody('CheckoutRequest'),
        responses: {
          201: itemResponse('CheckoutResult'),
          400: { description: 'Cart is empty or the card is invalid', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          401: unauthorized,
          402: { description: 'Card declined: nothing is charged and the reserved stock is released', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          409: { description: 'Not enough stock for one of the items (nothing is reserved)' },
        },
      },
    },
    '/api/orders/{id}': {
      get: { tags: ['orders'], summary: 'Get an order by id', parameters: [idParam('order', 1)], responses: { 200: itemResponse('Order'), 404: notFound } },
    },

    '/api/cart': {
      get: { tags: ['cart'], summary: "The signed-in user's cart", ...secured, responses: { 200: itemResponse('Cart'), 401: unauthorized } },
      post: { tags: ['cart'], summary: 'Add a product to the cart', ...secured, requestBody: jsonBody('NewCartItem'), responses: { 201: itemResponse('Cart'), 400: badRequest, 401: unauthorized, 404: notFound } },
      delete: { tags: ['cart'], summary: 'Empty the cart', ...secured, responses: { 200: itemResponse('Cart'), 401: unauthorized } },
    },
    '/api/cart/{productId}': {
      patch: {
        tags: ['cart'], summary: 'Set the quantity of a cart line (0 removes it)', ...secured,
        parameters: [{ name: 'productId', in: 'path', required: true, schema: { type: 'integer', example: 1 } }],
        requestBody: jsonBody('CartQuantity'),
        responses: { 200: itemResponse('Cart'), 400: badRequest, 401: unauthorized, 404: notFound },
      },
      delete: {
        tags: ['cart'], summary: 'Remove a product from the cart', ...secured,
        parameters: [{ name: 'productId', in: 'path', required: true, schema: { type: 'integer', example: 1 } }],
        responses: { 200: itemResponse('Cart'), 401: unauthorized },
      },
    },

    '/api/inventory': {
      get: { tags: ['inventory'], summary: 'List inventory stock levels', responses: { 200: listResponse('InventoryItem') } },
    },
    '/api/inventory/{id}': {
      get: { tags: ['inventory'], summary: 'Get an inventory item by id', parameters: [idParam('inventory item', 1)], responses: { 200: itemResponse('InventoryItem'), 404: notFound } },
    },

    '/api/payments': {
      get: { tags: ['payments'], summary: 'List recent payments (public fields only, newest first)', responses: { 200: listResponse('PublicPayment') } },
    },
    '/api/payments/mine': {
      get: { tags: ['payments'], summary: "The signed-in user's payments, newest first", ...secured, responses: { 200: listResponse('Payment'), 401: unauthorized } },
    },
    '/api/payments/{id}': {
      get: { tags: ['payments'], summary: 'Get a payment by id (public fields only)', parameters: [idParam('payment', 1)], responses: { 200: itemResponse('PublicPayment'), 404: notFound } },
    },
    '/api/notifications': {
      get: { tags: ['notifications'], summary: 'List notifications', responses: { 200: listResponse('Notification') } },
      post: {
        tags: ['notifications'], summary: 'Send a notification',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/NewNotification' } } } },
        responses: { 201: itemResponse('Notification'), 400: badRequest },
      },
    },

    '/api/reviews': {
      get: { tags: ['reviews'], summary: 'List product reviews', responses: { 200: listResponse('Review') } },
      post: {
        tags: ['reviews'], summary: 'Submit a review',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/NewReview' } } } },
        responses: { 201: itemResponse('Review'), 400: badRequest },
      },
    },

    '/api/auth/register': {
      post: {
        tags: ['auth'], summary: 'Create an account and start a session (sets the HttpOnly sid cookie)',
        requestBody: jsonBody('RegisterRequest'),
        responses: {
          201: itemResponse('AccountResponse'), 400: badRequest,
          409: { description: 'Username or email already registered' },
          429: { description: 'Too many registrations from this client' },
        },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['auth'], summary: 'Sign in with username or email (sets the HttpOnly sid cookie)',
        requestBody: jsonBody('LoginRequest'),
        responses: {
          200: itemResponse('AccountResponse'),
          401: { description: 'Invalid credentials', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          429: { description: 'Too many failed attempts; see Retry-After' },
        },
      },
    },
    '/api/auth/logout': {
      post: { tags: ['auth'], summary: 'End the session (clears the cookie)', responses: { 204: { description: 'Signed out' } } },
    },
    '/api/auth/me': {
      get: { tags: ['auth'], summary: 'The signed-in account', ...secured, responses: { 200: itemResponse('Account'), 401: unauthorized } },
    },
    '/api/auth/accounts/count': {
      get: { tags: ['auth'], summary: 'Number of registered accounts', responses: { 200: { description: 'OK' } } },
    },

    '/api/shipments': {
      get: { tags: ['shipping'], summary: 'List shipments', responses: { 200: listResponse('Shipment') } },
    },
    '/api/shipments/{id}': {
      get: { tags: ['shipping'], summary: 'Get a shipment by id', parameters: [idParam('shipment', 1)], responses: { 200: itemResponse('Shipment'), 404: notFound } },
    },

    '/api/search': {
      get: {
        tags: ['search'], summary: 'Search the product catalog',
        parameters: [{ name: 'q', in: 'query', schema: { type: 'string', example: 'mouse' }, description: 'search term' }],
        responses: { 200: itemResponse('SearchResult') },
      },
    },

    '/api/stats': {
      get: { tags: ['analytics'], summary: 'Get platform-wide stats', responses: { 200: itemResponse('Stats') } },
    },
  },
  components: {
    schemas: {
      Health: { type: 'object', properties: { status: { type: 'string', example: 'ok' }, service: { type: 'string' } } },
      Error: { type: 'object', properties: { error: { type: 'string' } } },

      User: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' } } },
      NewUser: { type: 'object', required: ['name'], properties: { name: { type: 'string', example: 'Charlie' } } },

      Product: {
        type: 'object',
        properties: {
          id: { type: 'integer' }, name: { type: 'string' }, price: { type: 'number' },
          category: { type: 'string' }, description: { type: 'string' }, icon: { type: 'string' },
        },
      },

      Order: {
        type: 'object',
        properties: {
          id: { type: 'integer' }, userId: { type: 'integer' }, product: { type: 'string' }, quantity: { type: 'integer' },
          status: { type: 'string' }, unitPrice: { type: 'number', nullable: true }, checkoutRef: { type: 'string', nullable: true },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
      NewOrder: {
        type: 'object', required: ['product', 'quantity'],
        properties: { product: { type: 'string', example: 'Keyboard' }, quantity: { type: 'integer', example: 1 } },
      },
      CheckoutResult: {
        type: 'object',
        properties: { checkoutRef: { type: 'string' }, total: { type: 'number' }, payment: { $ref: '#/components/schemas/Payment' }, orders: { type: 'array', items: { $ref: '#/components/schemas/Order' } } },
      },

      CartLine: {
        type: 'object',
        properties: {
          productId: { type: 'integer' }, name: { type: 'string' }, icon: { type: 'string' }, category: { type: 'string' },
          price: { type: 'number' }, quantity: { type: 'integer' }, lineTotal: { type: 'number' },
        },
      },
      Cart: {
        type: 'object',
        properties: { items: { type: 'array', items: { $ref: '#/components/schemas/CartLine' } }, count: { type: 'integer' }, subtotal: { type: 'number' } },
      },
      NewCartItem: {
        type: 'object', required: ['productId'],
        properties: { productId: { type: 'integer', example: 2 }, quantity: { type: 'integer', example: 1, minimum: 1, maximum: 20 } },
      },
      CartQuantity: { type: 'object', required: ['quantity'], properties: { quantity: { type: 'integer', example: 3, minimum: 0, maximum: 20 } } },

      InventoryItem: { type: 'object', properties: { id: { type: 'integer' }, product: { type: 'string' }, stock: { type: 'integer' } } },

      Card: {
        type: 'object',
        required: ['number', 'expMonth', 'expYear', 'cvc', 'name'],
        properties: {
          number: { type: 'string', example: '4242 4242 4242 4242' },
          expMonth: { type: 'integer', example: 12 },
          expYear: { type: 'integer', example: 2030 },
          cvc: { type: 'string', example: '123' },
          name: { type: 'string', example: 'Demo User' },
        },
      },
      CheckoutRequest: { type: 'object', required: ['card'], properties: { card: { $ref: '#/components/schemas/Card' } } },
      Payment: {
        type: 'object',
        properties: {
          id: { type: 'integer' }, userId: { type: 'integer' }, checkoutRef: { type: 'string' }, amount: { type: 'number' },
          currency: { type: 'string', example: 'USD' }, status: { type: 'string', enum: ['succeeded', 'declined', 'refunded'] },
          brand: { type: 'string', example: 'visa' }, last4: { type: 'string', example: '4242' },
          expMonth: { type: 'integer' }, expYear: { type: 'integer' }, cardholder: { type: 'string' },
          failureCode: { type: 'string', nullable: true, example: 'card_declined' },
          createdAt: { type: 'string', format: 'date-time' }, refundedAt: { type: 'string', format: 'date-time', nullable: true },
        },
      },
      PublicPayment: {
        type: 'object',
        properties: {
          id: { type: 'integer' }, amount: { type: 'number' }, currency: { type: 'string' }, status: { type: 'string' },
          brand: { type: 'string' }, last4: { type: 'string' }, createdAt: { type: 'string', format: 'date-time' },
        },
      },

      Notification: { type: 'object', properties: { id: { type: 'integer' }, userId: { type: 'integer' }, message: { type: 'string' } } },
      NewNotification: { type: 'object', required: ['userId', 'message'], properties: { userId: { type: 'integer', example: 1 }, message: { type: 'string', example: 'Your order shipped' } } },

      Review: { type: 'object', properties: { id: { type: 'integer' }, productId: { type: 'integer' }, rating: { type: 'integer' }, comment: { type: 'string' } } },
      NewReview: {
        type: 'object', required: ['productId', 'rating'],
        properties: { productId: { type: 'integer', example: 1 }, rating: { type: 'integer', example: 5 }, comment: { type: 'string', example: 'Great keyboard' } },
      },

      RegisterRequest: {
        type: 'object', required: ['username', 'email', 'password'],
        properties: {
          fullName: { type: 'string', example: 'Demo User' },
          username: { type: 'string', example: 'demo_user', pattern: '^[a-z0-9_.-]{3,30}$' },
          email: { type: 'string', format: 'email', example: 'demo@example.com' },
          password: { type: 'string', format: 'password', minLength: 8, maxLength: 72, example: 'Demo12345' },
        },
      },
      LoginRequest: {
        type: 'object', required: ['login', 'password'],
        properties: { login: { type: 'string', example: 'demo_user', description: 'username or email' }, password: { type: 'string', format: 'password', example: 'Demo12345' } },
      },
      Account: {
        type: 'object',
        properties: {
          id: { type: 'integer' }, userId: { type: 'integer' }, username: { type: 'string' }, fullName: { type: 'string', nullable: true },
          email: { type: 'string' }, role: { type: 'string' }, createdAt: { type: 'string', format: 'date-time' }, lastLoginAt: { type: 'string', format: 'date-time' },
        },
      },
      AccountResponse: { type: 'object', properties: { account: { $ref: '#/components/schemas/Account' } } },

      Shipment: { type: 'object', properties: { id: { type: 'integer' }, orderId: { type: 'integer' }, carrier: { type: 'string' }, status: { type: 'string' } } },

      SearchResult: { type: 'object', properties: { query: { type: 'string' }, results: { type: 'array', items: { type: 'string' } } } },

      Stats: {
        type: 'object',
        properties: {
          totalUsers: { type: 'integer' }, registeredAccounts: { type: 'integer' }, totalOrders: { type: 'integer' },
          totalProducts: { type: 'integer' }, totalRevenue: { type: 'number' }, uptimeSeconds: { type: 'integer' },
          sources: { type: 'object', additionalProperties: { type: 'string', enum: ['up', 'down'] } },
        },
      },
    },
    securitySchemes: {
      sessionCookie: { type: 'apiKey', in: 'cookie', name: 'sid', description: 'HttpOnly session cookie set by /api/auth/login' },
    },
  },
};
