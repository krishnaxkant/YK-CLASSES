-- ACST seating-plan publishing and notification queue creation.
-- Publishing and outbox insertion happen in one transaction.
-- Actual provider delivery is handled separately by the notification dispatcher.

ALTER TABLE private.acst_notification_outbox
    DROP CONSTRAINT IF EXISTS acst_notification_outbox_channel_check;

ALTER TABLE private.acst_notification_outbox
    ADD CONSTRAINT acst_notification_outbox_channel_check
    CHECK (channel = ANY (ARRAY['email'::text, 'sms'::text, 'whatsapp'::text]));

CREATE OR REPLACE FUNCTION public.admin_publish_acst_exam_session(
    p_actor_id uuid,
    p_session_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
    v_actor_role text;
    v_actor_active boolean;
    v_session private.acst_exam_sessions%ROWTYPE;
    v_preview jsonb;
    v_assignments jsonb;
    v_publish_version integer;
    v_queued_count integer := 0;
BEGIN
    -- Verify the caller is an active administrator.
    SELECT p.role::text, p.is_active
      INTO v_actor_role, v_actor_active
      FROM public.profiles AS p
     WHERE p.id = p_actor_id;

    IF v_actor_role IS DISTINCT FROM 'admin' OR v_actor_active IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'Active administrator access is required.';
    END IF;

    -- Serialize concurrent publish attempts for this session.
    SELECT *
      INTO v_session
      FROM private.acst_exam_sessions
     WHERE id = p_session_id
     FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Exam session was not found.';
    END IF;

    IF v_session.status <> 'draft' THEN
        RAISE EXCEPTION 'Only a draft exam session can be published.';
    END IF;

    -- Re-run the existing authoritative preview validation inside this transaction.
    v_preview := public.admin_get_acst_session_preview(p_actor_id, p_session_id);

    IF COALESCE((v_preview->>'success')::boolean, false) IS NOT TRUE THEN
        RAISE EXCEPTION 'Could not validate the exam session before publishing.';
    END IF;

    IF COALESCE((v_preview->>'canPublish')::boolean, false) IS NOT TRUE THEN
        RAISE EXCEPTION USING
            MESSAGE = 'The seating plan has validation issues and cannot be published.',
            DETAIL = COALESCE(v_preview->'validationIssues', '[]'::jsonb)::text;
    END IF;

    v_assignments := COALESCE(v_preview->'assignments', '[]'::jsonb);

    IF jsonb_typeof(v_assignments) <> 'array' OR jsonb_array_length(v_assignments) = 0 THEN
        RAISE EXCEPTION 'At least one assigned student is required before publishing.';
    END IF;

    v_publish_version := v_session.publish_version + 1;

    -- Create one outbox item per assignment, channel and distinct destination.
    -- If applicant and guardian share a phone number, that destination is queued once
    -- for SMS and once for WhatsApp for that student.
    WITH assignment_rows AS (
        SELECT
            (a.item->>'assignmentId')::uuid AS assignment_id,
            (a.item->>'applicationId')::uuid AS application_id,
            a.item AS assignment_data
        FROM jsonb_array_elements(v_assignments) AS a(item)
    ), recipient_candidates AS (
        SELECT
            ar.assignment_id,
            ar.application_id,
            ar.assignment_data,
            'email'::text AS channel,
            ar.assignment_data->>'email' AS recipient,
            'applicant'::text AS recipient_role
        FROM assignment_rows AS ar

        UNION ALL

        SELECT
            ar.assignment_id,
            ar.application_id,
            ar.assignment_data,
            'sms'::text,
            ar.assignment_data->>'mobileNumber',
            'applicant'::text
        FROM assignment_rows AS ar

        UNION ALL

        SELECT
            ar.assignment_id,
            ar.application_id,
            ar.assignment_data,
            'sms'::text,
            ar.assignment_data->>'guardianMobileNumber',
            'guardian'::text
        FROM assignment_rows AS ar

        UNION ALL

        SELECT
            ar.assignment_id,
            ar.application_id,
            ar.assignment_data,
            'whatsapp'::text,
            ar.assignment_data->>'mobileNumber',
            'applicant'::text
        FROM assignment_rows AS ar

        UNION ALL

        SELECT
            ar.assignment_id,
            ar.application_id,
            ar.assignment_data,
            'whatsapp'::text,
            ar.assignment_data->>'guardianMobileNumber',
            'guardian'::text
        FROM assignment_rows AS ar
    ), normalized_recipients AS (
        SELECT
            rc.*,
            CASE
                WHEN rc.channel = 'email' THEN lower(btrim(rc.recipient))
                ELSE CASE
                    WHEN length(regexp_replace(btrim(rc.recipient), '[^0-9]', '', 'g')) = 12
                     AND left(regexp_replace(btrim(rc.recipient), '[^0-9]', '', 'g'), 2) = '91'
                        THEN right(regexp_replace(btrim(rc.recipient), '[^0-9]', '', 'g'), 10)
                    WHEN length(regexp_replace(btrim(rc.recipient), '[^0-9]', '', 'g')) = 11
                     AND left(regexp_replace(btrim(rc.recipient), '[^0-9]', '', 'g'), 1) = '0'
                        THEN right(regexp_replace(btrim(rc.recipient), '[^0-9]', '', 'g'), 10)
                    ELSE regexp_replace(btrim(rc.recipient), '[^0-9]', '', 'g')
                END
            END AS normalized_recipient
        FROM recipient_candidates AS rc
        WHERE rc.recipient IS NOT NULL
          AND btrim(rc.recipient) <> ''
    ), deduplicated_recipients AS (
        SELECT
            nr.assignment_id,
            nr.application_id,
            nr.assignment_data,
            nr.channel,
            nr.normalized_recipient,
            (array_agg(btrim(nr.recipient) ORDER BY CASE nr.recipient_role WHEN 'applicant' THEN 0 ELSE 1 END))[1] AS recipient,
            array_agg(DISTINCT nr.recipient_role) AS recipient_roles
        FROM normalized_recipients AS nr
        WHERE nr.normalized_recipient <> ''
        GROUP BY
            nr.assignment_id,
            nr.application_id,
            nr.assignment_data,
            nr.channel,
            nr.normalized_recipient
    )
    INSERT INTO private.acst_notification_outbox (
        application_id,
        session_id,
        seat_assignment_id,
        notification_kind,
        channel,
        recipient,
        payload,
        idempotency_key
    )
    SELECT
        dr.application_id,
        p_session_id,
        dr.assignment_id,
        'exam_schedule',
        dr.channel,
        dr.recipient,
        jsonb_build_object(
            'templateKey', 'acst_seating_plan_published',
            'notificationKind', 'exam_schedule',
            'recipientRoles', to_jsonb(dr.recipient_roles),
            'session', jsonb_build_object(
                'id', p_session_id,
                'sessionName', v_preview->'session'->>'sessionName',
                'examDate', v_preview->'session'->>'examDate',
                'reportingTime', v_preview->'session'->>'reportingTime',
                'startTime', v_preview->'session'->>'startTime',
                'durationMinutes', v_preview->'session'->>'durationMinutes',
                'venueName', v_preview->'session'->>'venueName',
                'venueAddress', v_preview->'session'->>'venueAddress',
                'publishVersion', v_publish_version
            ),
            'student', jsonb_build_object(
                'applicationId', dr.application_id,
                'fullName', dr.assignment_data->>'fullName',
                'applicationNumber', dr.assignment_data->>'applicationNumber',
                'classCode', dr.assignment_data->>'classCode',
                'className', dr.assignment_data->>'className',
                'courseName', dr.assignment_data->>'courseName'
            ),
            'seat', jsonb_build_object(
                'assignmentId', dr.assignment_id,
                'seatNumber', dr.assignment_data->>'seatNumber',
                'floorNumber', dr.assignment_data->>'floorNumber',
                'floorName', dr.assignment_data->>'floorName',
                'spaceType', dr.assignment_data->>'spaceType',
                'locationName', dr.assignment_data->>'locationName',
                'columnNumber', dr.assignment_data->>'columnNumber',
                'benchNumber', dr.assignment_data->>'benchNumber',
                'benchSide', dr.assignment_data->>'benchSide'
            )
        ),
        format(
            'acst-seating:%s:v%s:%s:%s:%s',
            p_session_id,
            v_publish_version,
            dr.assignment_id,
            dr.channel,
            dr.normalized_recipient
        )
    FROM deduplicated_recipients AS dr
    ON CONFLICT (idempotency_key) DO NOTHING;

    GET DIAGNOSTICS v_queued_count = ROW_COUNT;

    -- The session publish and notification queue are committed atomically.
    UPDATE private.acst_exam_sessions
       SET status = 'published',
           publish_version = v_publish_version,
           published_at = now(),
           published_by = p_actor_id,
           updated_at = now()
     WHERE id = p_session_id;

    RETURN jsonb_build_object(
        'success', true,
        'sessionId', p_session_id,
        'publishVersion', v_publish_version,
        'assignedStudents', jsonb_array_length(v_assignments),
        'notificationsQueued', v_queued_count,
        'message', 'Seating plan published and notifications queued for delivery.'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_publish_acst_exam_session(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_publish_acst_exam_session(uuid, uuid) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_publish_acst_exam_session(uuid, uuid) TO service_role;
