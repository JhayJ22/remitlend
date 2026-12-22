/**
 * @swagger
 * /admin/audit-logs:
 *   get:
 *     summary: Get audit logs
 *     tags:
 *       - Admin
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: actor
 *         schema:
 *           type: string
 *       - in: query
 *         name: action
 *         schema:
 *           type: string
 *       - in: query
 *         name: from
 *         schema:
 *           type: string
 *           format: date-time
 *       - in: query
 *         name: to
 *         schema:
 *           type: string
 *           format: date-time
 *       - in: query
 *         name: cursor
 *         schema:
 *           type: string
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *       - in: query
 *         name: withTotal
 *         schema:
 *           type: boolean
 *     responses:
 *       200:
 *         description: Audit logs retrieved successfully
 */

/**
 * @swagger
 * /admin/discrepancies:
 *   get:
 *     summary: List reconciliation discrepancies with filters
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *       - in: query
 *         name: severity
 *         schema:
 *           type: string
 *       - in: query
 *         name: type
 *         schema:
 *           type: string
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Discrepancy records
 *
 * /admin/discrepancies/export:
 *   get:
 *     summary: Export reconciliation discrepancies as CSV
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: startDate
 *         schema:
 *           type: string
 *           format: date-time
 *       - in: query
 *         name: endDate
 *         schema:
 *           type: string
 *           format: date-time
 *     responses:
 *       200:
 *         description: CSV stream of discrepancies
 *
 * /admin/discrepancies/{id}/acknowledge:
 *   post:
 *     summary: Acknowledge a discrepancy record with operator review note
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               note:
 *                 type: string
 *     responses:
 *       200:
 *         description: Discrepancy acknowledged
 */

/**
 * @swagger
 * /admin/webhooks/dead-letter:
 *   get:
 *     summary: List dead-lettered webhook deliveries (paginated)
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 100
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           minimum: 1
 *       - in: query
 *         name: offset
 *         schema:
 *           type: integer
 *           minimum: 0
 *     responses:
 *       200:
 *         description: Paginated dead-letter deliveries
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Admin role required
 *
 * /admin/webhooks/dead-letter/{id}/reprocess:
 *   post:
 *     summary: Reprocess one dead-lettered webhook delivery
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       202:
 *         description: Delivery reprocessed
 *       400:
 *         description: Invalid id
 *       409:
 *         description: Delivery is not dead-lettered
 *
 * /admin/webhooks/dead-letter/bulk-reprocess:
 *   post:
 *     summary: Reprocess up to 100 dead-lettered webhook deliveries
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [ids]
 *             properties:
 *               ids:
 *                 type: array
 *                 maxItems: 100
 *                 items:
 *                   type: integer
 *     responses:
 *       202:
 *         description: Bulk reprocess result
 *       400:
 *         description: Invalid or oversized id list
 *       409:
 *         description: Idempotency conflict
 */
