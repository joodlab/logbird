package com.example.bookings;

import java.util.List;
import java.util.Map;
import java.util.function.Function;
import java.util.stream.Collectors;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Profile;
import org.springframework.security.authorization.AuthorizationDecision;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.core.userdetails.UsernameNotFoundException;
import org.springframework.security.crypto.factory.PasswordEncoderFactories;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.web.SecurityFilterChain;

@Configuration
class SecurityConfiguration {
    @Bean
    SecurityFilterChain api(HttpSecurity http) throws Exception {
        // A login that does not resolve to a hotel's staff has no tenant, so it may do nothing.
        return http.authorizeHttpRequests(requests -> requests.anyRequest()
                        .access((login, request) -> new AuthorizationDecision(login.get().getPrincipal() instanceof Staff)))
                .httpBasic(Customizer.withDefaults())
                .sessionManagement(session -> session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                // Safe for command-line clients and bearer tokens. Keep CSRF protection on if browsers sign in here.
                .csrf(csrf -> csrf.disable())
                .build();
    }

    @Bean
    PasswordEncoder passwordEncoder() {
        return PasswordEncoderFactories.createDelegatingPasswordEncoder();
    }

    /** Three fictional people at two fictional hotels. Without the demo profile, provide your own way to resolve Staff. */
    @Bean
    @Profile("demo")
    UserDetailsService demoStaff(PasswordEncoder encoder, @Value("${demo.password}") String password) {
        String hash = encoder.encode(password);
        Map<String, Staff> staff = List.of(
                        new Staff("usr_lina", "Lina Haddad", "azure-hotels", "Azure Hotels", "lina", hash),
                        new Staff("usr_omar", "Omar Nasser", "azure-hotels", "Azure Hotels", "omar", hash),
                        new Staff("usr_noor", "Noor Saleh", "cedar-inn", "Cedar Inn", "noor", hash))
                .stream()
                .collect(Collectors.toMap(Staff::username, Function.identity()));
        return username -> {
            Staff found = staff.get(username);
            if (found == null) throw new UsernameNotFoundException("Unknown user");
            return found;
        };
    }
}
