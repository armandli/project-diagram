# Shop architecture

## System context

```mermaid
C4Context
title Shop — system context
Person(buyer, "Buyer", "Browses and orders products")
Person(admin, "Store admin", "Manages catalog and orders")
System(shop, "Shop Platform", "Online store for small merchants")
System_Ext(pay, "Stripe", "Card payments")
System_Ext(mail, "SendGrid", "Transactional e-mail")
System_Ext(ship, "Carrier API", "Shipping labels and tracking")
Rel(buyer, shop, "Orders from", "HTTPS")
Rel(admin, shop, "Manages", "HTTPS")
Rel(shop, pay, "Charges cards", "REST")
Rel(shop, mail, "Sends receipts", "SMTP API")
Rel(shop, ship, "Buys labels", "REST")
```

## Containers

```mermaid
C4Container
title Shop Platform — containers
%% parent: System context / shop
Person(buyer, "Buyer")
Person(admin, "Store admin")
System_Boundary(shop, "Shop Platform") {
  Container(web, "Storefront", "Next.js", "Server-rendered shop pages")
  Container(console, "Admin Console", "React SPA", "Catalog and order management")
  Container(api, "Commerce API", "Go", "Carts, orders, catalog, checkout")
  Container(worker, "Fulfilment Worker", "Go", "Async jobs: e-mail, labels")
  ContainerDb(db, "Main DB", "PostgreSQL", "Products, orders, customers")
  ContainerQueue(queue, "Job Queue", "Redis Streams", "Fulfilment jobs")
}
System_Ext(pay, "Stripe")
System_Ext(mail, "SendGrid")
System_Ext(ship, "Carrier API")
Rel(buyer, web, "Uses", "HTTPS")
Rel(admin, console, "Uses", "HTTPS")
Rel(web, api, "Calls", "JSON")
Rel(console, api, "Calls", "JSON")
Rel(api, db, "Reads/writes", "SQL")
Rel(api, queue, "Enqueues jobs")
Rel(api, pay, "Charges", "REST")
Rel(worker, queue, "Consumes")
Rel(worker, mail, "Sends e-mail")
Rel(worker, ship, "Buys labels")
Rel(worker, db, "Updates orders")
```

## Commerce API components

```mermaid
flowchart LR
  %% parent: Containers / api
  subgraph http [HTTP layer]
    router[Router] --> auth[Auth middleware]
    auth --> handlers[Handlers]
  end
  subgraph domain [Domain]
    cart[Cart service]
    order[Order service]
    catalog[Catalog service]
    checkout{Checkout}
  end
  subgraph infra [Infrastructure]
    repo[(Repositories)]
    stripe[Stripe client]
    jobs[[Job publisher]]
  end
  handlers --> cart & order & catalog
  cart --> checkout
  checkout -->|paid| order
  checkout -.->|declined| cart
  checkout --> stripe
  order --> repo
  cart --> repo
  catalog --> repo
  order -->|order.created| jobs
```

## Order model

```mermaid
classDiagram
  %% parent: Commerce API components / order
  class Order {
    +UUID id
    +Status status
    +Money total
    +place() error
    +cancel() error
  }
  class LineItem {
    +SKU sku
    +int qty
    +Money price
  }
  class Status {
    <<enumeration>>
    PENDING
    PAID
    SHIPPED
  }
  Order "1" *-- "many" LineItem : contains
  Order --> Status
  Customer "1" o-- "*" Order : places
```

## Checkout flow

```mermaid
sequenceDiagram
  %% parent: Commerce API components / checkout
  autonumber
  actor B as Buyer
  participant W as Storefront
  participant A as Commerce API
  participant S as Stripe
  participant Q as Job Queue
  B->>W: Click "Pay"
  W->>A: POST /checkout
  A->>S: Create PaymentIntent
  alt card ok
    S-->>A: succeeded
    A->>Q: order.created
    A-->>W: 201 order
  else declined
    S-->>A: card_declined
    A-->>W: 402 retry
  end
  W-->>B: Show result
```
