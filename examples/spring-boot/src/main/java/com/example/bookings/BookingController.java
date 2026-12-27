package com.example.bookings;

import com.example.bookings.audit.BookingHistory;
import java.time.LocalDate;
import java.util.UUID;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.HttpStatus;
import org.springframework.http.ProblemDetail;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/api/bookings")
class BookingController {
    record NewBooking(String room, LocalDate night) {}

    record DoorCode(String doorCode) {}

    private final BookingService bookings;
    private final BookingHistory history;

    BookingController(BookingService bookings, BookingHistory history) {
        this.bookings = bookings;
        this.history = history;
    }

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    Booking hold(@AuthenticationPrincipal Staff staff, @RequestBody NewBooking body) {
        if (body.room() == null || body.room().isBlank() || body.night() == null)
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "room and night are required");
        return bookings.hold(staff, body.room(), body.night());
    }

    @PostMapping("/{id}/confirm")
    Booking confirm(@AuthenticationPrincipal Staff staff, @PathVariable UUID id) {
        return bookings.confirm(staff, id);
    }

    @PutMapping("/{id}/door-code")
    Booking changeDoorCode(@AuthenticationPrincipal Staff staff, @PathVariable UUID id, @RequestBody DoorCode body) {
        if (body.doorCode() == null || body.doorCode().isBlank())
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "doorCode is required");
        return bookings.changeDoorCode(staff, id, body.doorCode());
    }

    /** What a page of your product embeds. The browser never sees Logbird, a key or a token. */
    @GetMapping("/{id}/history")
    BookingHistory.Page history(@AuthenticationPrincipal Staff staff, @PathVariable UUID id, @RequestParam(required = false) String cursor) {
        bookings.find(staff, id);
        return history.read(staff.tenantId(), id, cursor);
    }

    @ExceptionHandler
    ProblemDetail roomTaken(DataIntegrityViolationException e) {
        if (!String.valueOf(e.getMessage()).contains("booking_room_night_once")) throw e;
        return ProblemDetail.forStatusAndDetail(HttpStatus.CONFLICT, "The room is already confirmed for that night");
    }
}
